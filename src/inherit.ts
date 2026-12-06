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
	/** Requested tools the child cannot get. */
	missing: string[];
}

const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);

/**
 * Decide a child's tools. Default: the parent's active tools. A role's `tools` list (globs allowed) picks
 * from every tool the parent can run. Tools the parent can run are proxied to its instances, so the
 * parent's extensions, MCP connections and permission hooks apply; other built-ins use the child's copy.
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
	for (const name of new Set(wanted)) {
		if (NO_NESTING.test(name)) continue;
		const info = infos.get(name);
		if (callable.has(name) && info) {
			proxies.push(proxyTool(ctx, info, "direct"));
			names.push(name);
		} else if (ORCHESTRATORS[name] && info) {
			extensions.push(ORCHESTRATORS[name]());
			names.push(name);
		} else if (BUILTINS.has(name)) names.push(name);
		else missing.push(name);
	}
	// With codemode or tool_search, the parent's tools that live behind them (MCP and the like) come along,
	// keeping their exposure, so the child's codemode lists them and its scripts run them on the parent.
	if (extensions.length) {
		for (const info of infos.values()) {
			const hidden = info.exposure === "codemode" || info.exposure === "deferred";
			if (hidden && callable.has(info.name) && !names.includes(info.name)) proxies.push(proxyTool(ctx, info, info.exposure));
		}
	}
	return { names, proxies, extensions, missing };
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
