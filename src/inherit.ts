import {
	createCodemodeExtension,
	createToolSearchExtension,
	type ExtensionAPI,
	type ExtensionToolContext,
	type InlineExtension,
	type ToolDefinition,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOLS } from "./config.ts";

/** Tools a child never gets: spawning more agents (no nesting), from this or any other subagent extension. */
const NO_NESTING = /^(subagent|subagents_.*|subagent_.*|contact_supervisor|bg_wait|ask_parent)$/;
/**
 * Tools that wake the session they run in (pi-background's jobs). Proxied, their wake-ups would reach the parent,
 * so the child loads the extension that registered them and its jobs report to the child.
 */
const OWN_COPY = new Set(["bg_run", "bg_status", "bg_kill"]);
/** Built-in tools a child can run on its own copy when the parent has them switched off. */
const BUILTINS = new Set(BUILTIN_TOOLS);
/** Tools that run other tools. They cannot be proxied, so the child runs its own copy on top of proxies. */
const ORCHESTRATORS: Record<string, () => InlineExtension> = {
	codemode: () => createCodemodeExtension({ mode: "on" }),
	tool_search: () => createToolSearchExtension(),
};

export interface ToolPlan {
	/** Names active in the child. */
	names: string[];
	/** Proxies that run on the parent's tool instances. */
	proxies: ToolDefinition[];
	/** The child's own copies of orchestrator tools (codemode, tool_search). */
	extensions: InlineExtension[];
	/** Extension files the child loads itself (see OWN_COPY). */
	extensionPaths: string[];
	/** Requested tools the child cannot get. */
	missing: string[];
	/** Inherited extension tools left out of the declared set; the child loads them with tool_search. */
	deferred: { name: string; summary: string }[];
}

/** First sentence of a description, for the child's list of tools it can load. */
const summary = (description: string) => {
	const first = description.trim().split(/\r?\n/)[0]!.split(/(?<=\.)\s/)[0]!;
	return first.length > 90 ? `${first.slice(0, 87)}...` : first;
};

const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);

/**
 * Decide a child's tools. Default: the parent's active tools. A role's `tools` list (globs allowed) picks
 * from every tool the parent can run. Tools the parent can run are proxied to its instances, so the
 * parent's extensions, MCP connections and permission hooks apply; other built-ins use the child's copy.
 * Inherited extension tools are deferred: callable and listed in the child's prompt, but their full definitions are
 * only sent once the child loads them with tool_search. A role's explicit list declares everything it names.
 */
export function planTools(pi: ExtensionAPI, ctx: ExtensionToolContext, requested: string[] | undefined): ToolPlan {
	const infos = new Map(pi.getAllTools().map((t) => [t.name, t]));
	const callable = new Set(ctx.tools.map((t) => t.name));
	const known = [...new Set([...callable, ...infos.keys(), ...BUILTINS])];
	const missing: string[] = [];
	let wanted: string[];
	if (requested) {
		wanted = [];
		for (const pattern of requested) {
			const re = glob(pattern);
			const hits = known.filter((n) => re.test(n));
			if (!hits.length) missing.push(pattern);
			wanted.push(...hits);
		}
	} else wanted = pi.getActiveTools();
	const names: string[] = [];
	const proxies: ToolDefinition[] = [];
	const extensions: InlineExtension[] = [];
	const deferred: ToolPlan["deferred"] = [];
	const extensionPaths = new Set<string>();
	const proxied = new Set<string>();
	for (const name of new Set(wanted)) {
		if (NO_NESTING.test(name)) continue;
		const info = infos.get(name);
		if (OWN_COPY.has(name) && info?.sourceInfo?.path) {
			extensionPaths.add(info.sourceInfo.path);
			names.push(name);
		} else if (callable.has(name) && info) {
			proxied.add(name);
			if (!requested && !BUILTINS.has(name)) {
				proxies.push(proxyTool(ctx, info, "deferred"));
				deferred.push({ name, summary: summary(info.description) });
			} else {
				proxies.push(proxyTool(ctx, info, "direct"));
				names.push(name);
			}
		} else if (ORCHESTRATORS[name] && info) {
			extensions.push(ORCHESTRATORS[name]());
			names.push(name);
		} else if (BUILTINS.has(name)) names.push(name);
		else missing.push(name);
	}
	// Tools switched on in the parent while the child runs (for example by a loader such as web_enable, whose call
	// runs on the parent) are added to the child too.
	if (!requested) extensions.push(followParent(pi, ctx, new Set([...names, ...proxied, ...BUILTINS])));
	if ((deferred.length || extensionPaths.size) && !names.includes("tool_search")) {
		extensions.push(ORCHESTRATORS.tool_search!());
		names.push("tool_search");
	}
	// With codemode or tool_search, the parent's tools that live behind them (MCP and the like) come along,
	// keeping their exposure, so the child's codemode lists them and its scripts run them on the parent.
	if (extensions.length) {
		for (const info of infos.values()) {
			const hidden = info.exposure === "codemode" || info.exposure === "deferred";
			if (hidden && callable.has(info.name) && !proxied.has(info.name) && !NO_NESTING.test(info.name) && !OWN_COPY.has(info.name)) {
				proxies.push(proxyTool(ctx, info, info.exposure));
			}
		}
	}
	return { names, proxies, extensions, extensionPaths: [...extensionPaths], missing, deferred };
}

function followParent(pi: ExtensionAPI, ctx: ExtensionToolContext, known: Set<string>): InlineExtension {
	return (child) => {
		child.on("tool_result", () => {
			const active = new Set(pi.getActiveTools());
			const fresh = pi
				.getAllTools()
				.filter((t) => active.has(t.name) && !known.has(t.name) && !NO_NESTING.test(t.name) && !OWN_COPY.has(t.name) && t.exposure === "direct");
			if (!fresh.length) return;
			for (const info of fresh) {
				known.add(info.name);
				child.registerTool(proxyTool(ctx, info, "direct"));
			}
			child.setActiveTools([...child.getActiveTools(), ...fresh.map((t) => t.name)]);
		});
	};
}

function proxyTool(ctx: ExtensionToolContext, info: ToolInfo, exposure: ToolInfo["exposure"]): ToolDefinition {
	return {
		name: info.name,
		label: info.name,
		description: info.description,
		parameters: info.parameters,
		promptGuidelines: info.promptGuidelines,
		exposure,
		namespace: info.namespace,
		annotations: info.annotations,
		async execute(_id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown) {
			// The child's signal, so stopping the child cancels the call and the parent's Esc does not.
			const out = await ctx.executeTool(info.name, params, {
				signal: signal ?? new AbortController().signal,
				onUpdate: onUpdate as never,
			});
			if (out.isError) {
				const text = out.result.content?.map((c) => (c.type === "text" ? c.text : "")).join("\n");
				throw new Error(text || `${info.name} failed`);
			}
			return out.result;
		},
	} as ToolDefinition;
}
