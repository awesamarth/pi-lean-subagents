import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type TUI, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { brief, type Child, type Manager } from "./manager.ts";

export function fmtTime(ms: number) {
	const s = Math.round(ms / 1000);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}
export function fmtCost(cost: number) {
	return cost > 0 ? `$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}` : "";
}

const ICON: Record<Child["state"], [string, Parameters<Theme["fg"]>[0]]> = {
	queued: ["○", "dim"],
	running: ["●", "accent"],
	asking: ["?", "warning"],
	done: ["✓", "success"],
	failed: ["✗", "error"],
	stopped: ["■", "muted"],
};

/** One line per child: icon, label, model, time, activity, cost. */
export function childLine(c: Child, theme: Theme): string {
	const [icon, color] = ICON[c.state];
	const model = c.model?.id ?? c.req.candidates[0]?.id ?? "?";
	const what = c.state === "asking" ? `asks: ${c.question?.text ?? ""}` : c.activity || c.state;
	const parts = [model, fmtTime(c.elapsedMs), what, fmtCost(c.cost)].filter(Boolean);
	return `${theme.fg(color, icon)} ${theme.bold(c.label)} ${theme.fg("dim", parts.join(" · "))}`;
}

/** Plain-text transcript of a child's session, for the agent (status tool) and the overlay. */
export function transcriptText(messages: AgentMessage[], maxToolChars = 300): string[] {
	const out: string[] = [];
	for (const m of messages as Array<AgentMessage & { role: string; content?: unknown }>) {
		if (m.role === "user") {
			out.push(`USER: ${textOf(m.content)}`);
		} else if (m.role === "assistant") {
			for (const part of (m.content as unknown as Array<Record<string, unknown>>) ?? []) {
				if (part.type === "text" && String(part.text).trim()) out.push(`ASSISTANT: ${part.text}`);
				else if (part.type === "toolCall") out.push(`→ ${part.name} ${brief(part.arguments)}`);
			}
			const err = (m as { errorMessage?: string }).errorMessage;
			if (err) out.push(`ERROR: ${err}`);
		} else if (m.role === "toolResult") {
			const text = textOf(m.content).trim();
			const isError = (m as { isError?: boolean }).isError;
			const clipped = text.length > maxToolChars ? `${text.slice(0, maxToolChars)}…` : text;
			out.push(`  ${isError ? "✗" : "←"} ${clipped.replace(/\n/g, "\n    ")}`);
		}
	}
	return out;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((p: { type?: string; text?: string }) => (p.type === "text" ? p.text : p.type === "image" ? "[image]" : ""))
		.join("");
}

export type OverlayAction = { kind: "steer" | "interrupt" | "stop" | "answer"; id: number } | undefined;

/** `/agents`: a list of children, Enter opens a live transcript, s/i/x act on the selected child. */
export class AgentsOverlay {
	private index = 0;
	private openId: number | undefined;
	private scroll = 0; // lines from the bottom
	private off: () => void;

	constructor(
		private tui: TUI,
		private theme: Theme,
		private manager: Manager,
		private done: (action: OverlayAction) => void,
		openId?: number,
	) {
		this.openId = openId;
		const ids = manager.list().map((c) => c.id);
		if (openId !== undefined) this.index = Math.max(0, ids.indexOf(openId));
		let pending = false;
		this.off = manager.onChange(() => {
			if (pending) return;
			pending = true;
			setTimeout(() => {
				pending = false;
				this.tui.requestRender();
			}, 150);
		});
	}

	private close(action: OverlayAction) {
		this.off();
		this.done(action);
	}

	private selected(): Child | undefined {
		return this.openId !== undefined ? this.manager.get(this.openId) : this.manager.list()[this.index];
	}

	handleInput(data: string): void {
		const child = this.selected();
		if (matchesKey(data, "escape") || data === "q") {
			if (this.openId !== undefined) {
				this.openId = undefined;
				this.scroll = 0;
			} else return this.close(undefined);
		} else if (this.openId === undefined && (matchesKey(data, "up") || data === "k")) {
			this.index = Math.max(0, this.index - 1);
		} else if (this.openId === undefined && (matchesKey(data, "down") || data === "j")) {
			this.index = Math.min(this.manager.list().length - 1, this.index + 1);
		} else if (this.openId === undefined && matchesKey(data, "enter") && child) {
			this.openId = child.id;
		} else if (this.openId !== undefined && (matchesKey(data, "up") || data === "k")) {
			this.scroll += 1;
		} else if (this.openId !== undefined && (matchesKey(data, "down") || data === "j")) {
			this.scroll = Math.max(0, this.scroll - 1);
		} else if (this.openId !== undefined && matchesKey(data, "pageUp")) {
			this.scroll += 15;
		} else if (this.openId !== undefined && matchesKey(data, "pageDown")) {
			this.scroll = Math.max(0, this.scroll - 15);
		} else if (child && data === "s") {
			return this.close({ kind: child.question ? "answer" : "steer", id: child.id });
		} else if (child && data === "i") {
			return this.close({ kind: "interrupt", id: child.id });
		} else if (child && data === "x") {
			return this.close({ kind: "stop", id: child.id });
		} else return;
		this.tui.requestRender();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const th = this.theme;
		const w = Math.max(20, width - 4); // inside the border
		const height = Math.max(10, Math.floor((this.tui.terminal?.rows ?? 40) * 0.8) - 2);
		const lines: string[] = [];
		const child = this.openId !== undefined ? this.manager.get(this.openId) : undefined;
		if (!child) {
			lines.push(th.bold(th.fg("accent", " Subagents")));
			const all = this.manager.list();
			if (!all.length) lines.push(th.fg("dim", " No subagents in this session."));
			all.forEach((c, i) => {
				const line = childLine(c, th);
				lines.push(i === this.index ? `${th.fg("accent", "▶")} ${line}` : `  ${line}`);
			});
			lines.push("");
			lines.push(th.fg("dim", " ↑↓ select · enter open · s steer/answer · i interrupt · x stop · esc close"));
		} else {
			lines.push(childLine(child, th));
			lines.push(th.fg("dim", ` ${child.modelName}${child.sessionFile ? ` · ${child.sessionFile}` : ""}`));
			if (child.question) lines.push(th.fg("warning", ` asks: ${child.question.text}`));
			lines.push(th.fg("dim", "─".repeat(w)));
			const body: string[] = [];
			const task = `TASK: ${child.req.task}`;
			const messages = child.session?.messages ?? [];
			for (const raw of messages.length ? transcriptText(messages) : [task]) {
				const styled = raw.startsWith("→")
					? th.fg("accent", raw)
					: raw.startsWith("  ")
						? th.fg("dim", raw)
						: raw.startsWith("ERROR")
							? th.fg("error", raw)
							: raw;
				body.push(...wrapTextWithAnsi(styled, w - 1).map((l) => ` ${l}`));
			}
			const room = height - lines.length - 2;
			this.scroll = Math.min(this.scroll, Math.max(0, body.length - room));
			const end = body.length - this.scroll;
			lines.push(...body.slice(Math.max(0, end - room), end));
			lines.push(th.fg("dim", "─".repeat(w)));
			lines.push(th.fg("dim", " ↑↓/pgup/pgdn scroll · s steer/answer · i interrupt · x stop · esc back"));
		}
		const edge = (s: string) => th.fg("border", s);
		return [
			edge(`╭${"─".repeat(w + 2)}╮`),
			...lines.map((l) => `${edge("│")} ${truncateToWidth(l, w, "…", true)} ${edge("│")}`),
			edge(`╰${"─".repeat(w + 2)}╯`),
		];
	}
}
