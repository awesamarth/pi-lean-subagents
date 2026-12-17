import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	type InlineExtension,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
	type ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BUILTIN_TOOLS, type Config, type RoleConfig } from "./config.ts";
import type { ToolPlan } from "./inherit.ts";

export type ChildState = "queued" | "running" | "asking" | "done" | "failed" | "stopped";
export const ACTIVE: ChildState[] = ["queued", "running", "asking"];

export interface SpawnRequest {
	task: string;
	role?: string;
	roleConfig?: RoleConfig;
	candidates: Model<Api>[];
	tools: ToolPlan;
	thinking?: string;
	fork: boolean;
}

export class Child {
	state: ChildState = "queued";
	session?: AgentSession;
	model?: Model<Api>;
	activity = "";
	result = "";
	error?: string;
	startedAt?: number;
	endedAt?: number;
	question?: { text: string; resolve: (answer: string) => void };
	/** Number of tool calls currently waiting on this child; they receive the result instead of a message. */
	awaited = 0;
	/** True once a run has ended and its delivery (message or waiting tool call) is decided. */
	settled = false;
	/** Runtime fallbacks, reported with the result. */
	fallbacks: string[] = [];
	stoppedBy?: "agent" | "user";
	redirect?: string;
	timedOut = false;
	private earlierCost = 0;

	constructor(
		readonly id: number,
		readonly req: SpawnRequest,
	) {}

	get label() {
		return `#${this.id}${this.req.role ? ` ${this.req.role}` : ""}`;
	}
	get modelName() {
		return this.model ? `${this.model.provider}/${this.model.id}` : (this.req.candidates[0]?.id ?? "?");
	}
	get cost() {
		return this.earlierCost + (this.session?.getSessionStats().cost ?? 0);
	}
	get elapsedMs() {
		return this.startedAt ? (this.endedAt ?? Date.now()) - this.startedAt : 0;
	}
	get sessionFile() {
		return this.session?.sessionManager.getSessionFile();
	}
	discardAttempt() {
		this.earlierCost += this.session?.getSessionStats().cost ?? 0;
		this.session?.dispose();
		this.session = undefined;
	}
}

export interface Host {
	cwd(): string;
	parentSessionFile(): string | undefined;
	modelRuntime(): Promise<ModelRuntime>;
	config(): Config;
	/** Tell the parent agent a child finished or has a question (only when no tool call is waiting on it). */
	notify(child: Child, kind: "finished" | "asking"): void;
}

const JOB_TOOLS = ["bg_run", "bg_status", "bg_kill"];
const JOBS_MARKER = "background_jobs";

/** Deferred marker that tool_search finds; loading it reveals the child's background-job tools. */
function jobsMarker(): InlineExtension {
	return (pi) =>
		pi.registerTool({
			name: JOBS_MARKER,
			label: "Background jobs",
			description:
				"Background jobs: bg_run starts a long command (dev server, build, test suite, download) without waiting and wakes you when it finishes or prints a line matching wake_on; bg_status shows its output; bg_kill stops it. Your jobs report to you. Ending your turn waits for them, and for the first wake-up of wake_on jobs. Jobs still running when you finish are stopped, so say so if the other agent expects something you started to keep running.",
			parameters: Type.Object({}),
			exposure: "deferred",
			execute: async () => ({ content: [{ type: "text", text: "Use bg_run, bg_status and bg_kill." }], details: {} }),
		});
}

/** Warn a child this long before its run's time limit: 5 minutes, or a fifth of a short limit. */
const warnBeforeMs = (minutes: number) => Math.min(5 * 60_000, (minutes * 60_000) / 5);

function childInstructions(minutes: number): string {
	return [
		"<subagent>",
		"You are a subagent: another agent started you to do one task. Do the task directly with your tools.",
		"Your final message is handed back to that agent as your result, so end with a complete, self-contained answer.",
		"If you are blocked on a decision you cannot make yourself, call ask_parent instead of guessing.",
		...(minutes > 0
			? [
					`Each run is limited to ${minutes} minutes; you get a warning ${Math.round(warnBeforeMs(minutes) / 60_000)} minutes before. When warned, wrap up: report what is done and what is left.`,
				]
			: []),
		"</subagent>",
	].join("\n");
}

export class Manager {
	readonly children = new Map<number, Child>();
	private nextId = 1;
	/** Set once the session shuts down: runs that end afterwards must not touch the stale extension API. */
	private disposed = false;
	private listeners = new Set<() => void>();

	constructor(private host: Host) {}

	onChange(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
	changed() {
		for (const fn of this.listeners) fn();
	}

	get(id: number) {
		return this.children.get(id);
	}
	list() {
		return [...this.children.values()];
	}
	active() {
		return this.list().filter((c) => ACTIVE.includes(c.state));
	}

	spawn(req: SpawnRequest): Child {
		const child = new Child(this.nextId++, req);
		this.children.set(child.id, child);
		this.pump();
		this.changed();
		return child;
	}

	/** Resolve when every child satisfies `done`, or the signal aborts. */
	until(done: () => boolean, signal?: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			if (done() || signal?.aborted) return resolve();
			const finish = () => {
				off();
				signal?.removeEventListener("abort", finish);
				resolve();
			};
			const off = this.onChange(() => done() && finish());
			signal?.addEventListener("abort", finish, { once: true });
		});
	}

	/** Wait until the children stop working (finished, failed, stopped) or ask a question. */
	async wait(children: Child[], signal?: AbortSignal) {
		for (const c of children) c.awaited++;
		try {
			await this.until(() => children.every((c) => c.settled || c.state === "asking"), signal);
		} finally {
			for (const c of children) c.awaited--;
		}
	}

	/** Steer, redirect, answer, or follow up, depending on what the child is doing. */
	async send(child: Child, message: string, interrupt = false): Promise<string> {
		if (child.question) {
			child.question.resolve(message);
			return `Answered ${child.label}'s question.`;
		}
		switch (child.state) {
			case "queued":
				child.req.task += `\n\n${message}`;
				return `${child.label} has not started; added to its task.`;
			case "running":
				if (interrupt) {
					child.redirect = message;
					await child.session?.abort();
					return `Interrupted ${child.label}; it continues with the new message.`;
				}
				await child.session?.steer(message);
				return `Steering message queued for ${child.label}; it sees it after its current step.`;
			default:
				if (!child.session) throw new Error(`${child.label} never started a session (${child.error ?? "no model"}).`);
				void this.drive(child, message);
				this.changed();
				return `${child.label} is continuing with your message.`;
		}
	}

	async stop(child: Child, by: "agent" | "user"): Promise<void> {
		child.stoppedBy = by;
		child.redirect = undefined;
		if (child.state === "queued") {
			child.state = "stopped";
			child.settled = true;
			this.changed();
			if (by === "user") this.host.notify(child, "finished");
			return;
		}
		if (child.state === "running" || child.state === "asking") await child.session?.abort();
	}

	async dispose() {
		this.disposed = true;
		const children = [...this.children.values()];
		for (const c of children) c.stoppedBy = "agent";
		await Promise.all(children.map((c) => this.stopJobs(c)));
		for (const c of children) c.session?.dispose();
		this.children.clear();
		this.listeners.clear();
	}

	private pump() {
		if (this.disposed) return;
		const max = Math.max(1, this.host.config().maxConcurrent);
		for (const c of this.children.values()) {
			if (this.list().filter((x) => x.state === "running" || x.state === "asking").length >= max) break;
			if (c.state === "queued") void this.start(c);
		}
	}

	/** First run: try each model of the fallback chain until one gets to work. */
	private async start(child: Child) {
		child.state = "running";
		child.startedAt = Date.now();
		child.activity = "starting";
		this.changed();
		const { candidates } = child.req;
		for (let i = 0; i < candidates.length; i++) {
			const model = candidates[i]!;
			const name = `${model.provider}/${model.id}`;
			try {
				child.session = await this.createSession(child, model);
				child.model = model;
			} catch (error) {
				child.fallbacks.push(`${name} could not start: ${errorText(error)}`);
				continue;
			}
			await this.runOnce(child, child.req.task);
			const didWork = child.session.messages.some((m) => m.role === "toolResult");
			const more = i < candidates.length - 1;
			// Fall back only before the child got to work: no tool ran yet, and it was not a timeout.
			if ((child.state as ChildState) === "failed" && !didWork && more && !child.timedOut) {
				child.fallbacks.push(`${name} failed (${child.error}); fell back`);
				child.discardAttempt();
				continue;
			}
			return this.afterRun(child);
		}
		child.state = "failed";
		child.error ??= `no model could start. ${child.fallbacks.join("; ")}`;
		child.endedAt = Date.now();
		this.finish(child);
	}

	/** Follow-up on a finished child. */
	private async drive(child: Child, message: string) {
		await this.runOnce(child, message);
		await this.afterRun(child);
	}

	private async afterRun(child: Child) {
		while (child.redirect !== undefined && !child.stoppedBy) {
			const next = child.redirect;
			child.redirect = undefined;
			await this.runOnce(child, next);
		}
		this.finish(child);
	}

	private async runOnce(child: Child, input: string) {
		const session = child.session!;
		child.state = "running";
		child.settled = false;
		child.error = undefined;
		child.stoppedBy = undefined;
		child.timedOut = false;
		child.endedAt = undefined;
		child.activity = "thinking";
		this.changed();
		const minutes = this.host.config().timeoutMinutes;
		const timer =
			minutes > 0
				? setTimeout(() => {
						child.timedOut = true;
						void session.abort();
					}, minutes * 60_000)
				: undefined;
		const warning =
			minutes > 0
				? setTimeout(() => {
						const left = Math.round(warnBeforeMs(minutes) / 60_000);
						session
							.steer(
								`[time limit] About ${left} minute${left === 1 ? "" : "s"} left in this run. Wrap up now: stop or finish what you are doing and report what is done and what is left.`,
							)
							.catch(() => {});
					}, minutes * 60_000 - warnBeforeMs(minutes))
				: undefined;
		try {
			await session.prompt(input);
		} catch (error) {
			child.error = errorText(error);
		} finally {
			if (timer) clearTimeout(timer);
			if (warning) clearTimeout(warning);
		}
		const last = [...session.messages].reverse().find((m) => m.role === "assistant") as AssistantMessage | undefined;
		if (child.redirect !== undefined && last?.stopReason === "aborted") child.state = "running";
		else if (child.stoppedBy) child.state = "stopped";
		else if (child.timedOut) {
			child.state = "failed";
			child.error = `timed out after ${minutes} min (leanSubagents.timeoutMinutes); a follow-up with subagent_send continues it with its context`;
		} else if (child.error || last?.stopReason === "error") {
			child.state = "failed";
			child.error ??= last?.errorMessage ?? "unknown error";
		} else if (last?.stopReason === "aborted") child.state = "stopped";
		else child.state = "done";
		child.result = session.getLastAssistantText() ?? "";
		child.activity = "";
		child.endedAt = Date.now();
		this.changed();
	}

	private finish(child: Child) {
		if (this.disposed) return;
		void this.stopJobs(child);
		const silent = child.awaited > 0 || child.stoppedBy === "agent";
		if (!silent) this.host.notify(child, "finished");
		child.settled = true;
		this.changed();
		this.pump();
	}

	private async createSession(child: Child, model: Model<Api>): Promise<AgentSession> {
		const cwd = this.host.cwd();
		const agentDir = getAgentDir();
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const rolePrompt = child.req.roleConfig?.prompt;
		const jobs = child.req.tools.extensionPaths.length > 0;
		const deferred = [
			...child.req.tools.deferred,
			...(jobs ? [{ name: "bg_run, bg_status, bg_kill", summary: `background jobs; load with tool_search "background jobs"` }] : []),
		];
		const moreTools = deferred.length
			? `<more-tools>\nThese tools are available but not loaded; load one with tool_search (search by its name) before using it:\n${deferred.map((t) => `- ${t.name}: ${t.summary}`).join("\n")}\n</more-tools>`
			: undefined;
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			// Extension code (hooks, widgets, sounds) stays in the parent; its tools reach the child as proxies.
			noExtensions: true,
			extensionFactories: [...child.req.tools.extensions, ...(jobs ? [this.holdForWakes(child), jobsMarker()] : [])],
			additionalExtensionPaths: child.req.tools.extensionPaths,
			noPromptTemplates: true,
			noThemes: true,
			appendSystemPromptOverride: (base) => [
				...base,
				childInstructions(this.host.config().timeoutMinutes),
				...(moreTools ? [moreTools] : []),
				...(rolePrompt ? [rolePrompt] : []),
			],
		});
		await resourceLoader.reload();
		const sessionDir = join(agentDir, "lean-subagents", "sessions");
		const parentFile = this.host.parentSessionFile();
		const sessionManager =
			child.req.fork && parentFile
				? SessionManager.forkFrom(parentFile, cwd, sessionDir)
				: SessionManager.create(cwd, sessionDir);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime: await this.host.modelRuntime(),
			model,
			thinkingLevel: child.req.thinking as never,
			tools: toolSelection([...child.req.tools.names, "ask_parent"]),
			customTools: [...child.req.tools.proxies, this.askParentTool(child, jobs)],
			resourceLoader,
			sessionManager,
			settingsManager,
		});
		session.subscribe((event) => this.onEvent(child, event));
		return session;
	}

	/** Stop the child's background jobs (its own pi-background copy stops them on session_shutdown). */
	private async stopJobs(child: Child) {
		if (!child.req.tools.extensionPaths.length || !child.session) return;
		try {
			await child.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} catch {}
	}

	/**
	 * pi-background keeps a non-interactive run open until its jobs end, except jobs started with wake_on (servers).
	 * In a child, ending the turn to wait for such a wake-up would end the task, so hold the run until the first
	 * wake-up of each wake_on job is queued, then let Pi continue with it.
	 */
	private holdForWakes(child: Child): InlineExtension {
		return (pi) => {
			const waiting = new Set<string>();
			pi.on("tool_result", (event) => {
				const input = (event.input ?? {}) as { wake_on?: string; id?: string };
				if (event.toolName === "bg_run" && input.wake_on && !event.isError) {
					const id = (event.details as { id?: string } | undefined)?.id;
					if (id) waiting.add(id);
				} else if (event.toolName === "bg_kill" && input.id) waiting.delete(input.id);
			});
			pi.on("message_end", (event) => {
				const message = event.message as { role?: string; customType?: string; details?: { headline?: string } };
				if (message.role !== "custom" || message.customType !== "background-job") return;
				const id = /^(bg\d+)\b/.exec(message.details?.headline ?? "")?.[1];
				if (id) waiting.delete(id);
			});
			// A wake-up is queued on the agent (ctx.hasPendingMessages() only counts user steering), so ask the agent.
			const queued = () => child.session?.agent.hasQueuedMessages() ?? true;
			pi.on("agent_before_settle", async () => {
				while (waiting.size && !queued() && !child.timedOut && !child.stoppedBy) {
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
			});
		};
	}

	private onEvent(child: Child, event: AgentSessionEvent) {
		if (event.type === "tool_execution_start") {
			child.activity = `${event.toolName} ${brief(event.args)}`.replaceAll(`${this.host.cwd()}/`, "");
		} else if (event.type === "message_update") {
			const t = event.assistantMessageEvent.type;
			if (t === "thinking_delta" && child.activity !== "thinking") child.activity = "thinking";
			else if (t === "text_delta" && child.activity !== "writing") child.activity = "writing";
			else return;
		} else if (event.type !== "turn_end" && event.type !== "message_end") return;
		this.changed();
	}

	private askParentTool(child: Child, jobs: boolean): ToolDefinition {
		return {
			// Background-job tools stay hidden (no declarations, no prompt rules) until the child loads them
			// through tool_search, which activates the deferred `background_jobs` marker.
			...(jobs && {
				prepareLoadout: (loadout: ToolLoadout) =>
					loadout.declared.some((t) => t.name === JOBS_MARKER)
						? { hiddenDeclarations: [JOBS_MARKER] }
						: { hiddenDeclarations: loadout.declared.map((t) => t.name).filter((n) => JOB_TOOLS.includes(n)) },
			}),
			name: "ask_parent",
			label: "Ask parent",
			description:
				"Ask the agent that started you a question and wait for its answer. Use only when blocked on a decision you cannot make yourself.",
			parameters: Type.Object({ question: Type.String({ description: "The question, with the options you see" }) }),
			execute: async (_toolCallId, params: { question: string }, signal) => {
				const answer = await new Promise<string | undefined>((resolve) => {
					child.question = { text: params.question, resolve };
					child.state = "asking";
					this.changed();
					signal?.addEventListener("abort", () => resolve(undefined), { once: true });
					if (child.awaited === 0) this.host.notify(child, "asking");
				});
				child.question = undefined;
				if (child.state === "asking") child.state = "running";
				this.changed();
				if (answer === undefined) throw new Error("Interrupted before the parent answered.");
				return { content: [{ type: "text" as const, text: answer }], details: {} };
			},
		} as ToolDefinition;
	}
}

/**
 * `+name`/`-name` entries pick the active tools without making an allowlist: an allowlist would
 * unregister the proxies that sit behind codemode, which are registered but not active.
 */
function toolSelection(active: string[]): string[] {
	const off = [...BUILTIN_TOOLS, "codemode", "tool_search"].filter((n) => !active.includes(n));
	return [...off.map((n) => `-${n}`), ...active.map((n) => `+${n}`)];
}

export function brief(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const a = args as Record<string, unknown>;
	const v = a.path ?? a.command ?? a.pattern ?? a.question ?? a.url ?? Object.values(a)[0];
	return String(v ?? "")
		.replace(/\s+/g, " ")
		.slice(0, 60);
}

function errorText(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}
