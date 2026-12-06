import type { Api, Model } from "@earendil-works/pi-ai";

export interface RoleConfig {
	/** Model id, `provider/id`, tier name, or an ordered list of those (first usable wins). */
	model?: string | string[];
	/** Tools for the child, `*` globs allowed. Default: the tools the main agent has active. */
	tools?: string[];
	/** Extra instructions appended to the child's system prompt. */
	prompt?: string;
	/** Thinking level for the child. Default: the parent's current level. */
	thinking?: string;
	/** One line shown to the main agent so it knows when to use this role. */
	description?: string;
}

export interface Config {
	tiers: Record<string, string[]>;
	roles: Record<string, RoleConfig>;
	maxConcurrent: number;
	timeoutMinutes: number;
}

export const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"];

export function loadConfig(settings: unknown): Config {
	const raw = ((settings as Record<string, unknown> | undefined)?.leanSubagents ?? {}) as Partial<Config>;
	return {
		tiers: raw.tiers ?? {},
		roles: raw.roles ?? {},
		maxConcurrent: raw.maxConcurrent ?? 4,
		timeoutMinutes: raw.timeoutMinutes ?? 30,
	};
}

type AnyModel = Model<Api>;

const norm = (s: string) => s.toLowerCase().replace(/[\s._:]+/g, "-");
const price = (m: AnyModel) => (m.cost?.input ?? 0) + (m.cost?.output ?? 0);

/** Find one model by `provider/id` or bare id, tolerating `4.5` vs `4-5` and partial ids. */
export function findModel(spec: string, available: AnyModel[], preferProvider?: string): AnyModel | undefined {
	let pool = available;
	let id = spec.trim();
	const slash = id.indexOf("/");
	if (slash > 0 && available.some((m) => m.provider === id.slice(0, slash))) {
		pool = available.filter((m) => m.provider === id.slice(0, slash));
		id = id.slice(slash + 1);
	}
	const n = norm(id);
	const preferred = (list: AnyModel[]) => list.find((m) => m.provider === preferProvider) ?? list[0];
	const exact = pool.filter((m) => m.id === id || norm(m.id) === n);
	if (exact.length) return preferred(exact);
	// Partial match ("haiku-5-5"): shortest id wins, so undated ids beat dated snapshots.
	const partial = pool.filter((m) => norm(m.id).includes(n)).sort((a, b) => a.id.length - b.id.length);
	return preferred(partial.filter((m) => m.id.length === partial[0]?.id.length)) ?? partial[0];
}

export interface Resolution {
	candidates: AnyModel[];
	notes: string[];
}

/**
 * Turn a model spec (or role/tier reference) into an ordered fallback chain of usable models.
 * Tiers expand in place. An undefined `cheap` tier means the cheapest model of the parent's provider,
 * priced from Pi's model catalog.
 */
export function resolveModels(
	spec: string | string[] | undefined,
	config: Config,
	available: AnyModel[],
	parent: AnyModel | undefined,
	catalog: AnyModel[] = available,
): Resolution {
	const notes: string[] = [];
	const out: AnyModel[] = [];
	// Subscription providers list $0; borrow the catalog price of the same model id elsewhere.
	const listPrice = (m: AnyModel) =>
		price(m) || Math.max(0, ...catalog.filter((o) => norm(o.id) === norm(m.id)).map(price));
	const add = (m: AnyModel) => {
		if (!out.some((o) => o.provider === m.provider && o.id === m.id)) out.push(m);
	};
	const expand = (s: string, depth: number) => {
		const tier = config.tiers[s];
		if (tier && depth < 3) return tier.forEach((t) => expand(t, depth + 1));
		if (s === "cheap") {
			const cheapest = available
				.filter((m) => m.provider === parent?.provider && listPrice(m) > 0)
				.sort((a, b) => listPrice(a) - listPrice(b))[0];
			if (cheapest) return add(cheapest);
		}
		if (s === "inherit" && parent) return add(parent);
		const m = findModel(s, available, parent?.provider);
		if (m) add(m);
		else notes.push(`no usable model matches "${s}"`);
	};
	const specs = spec === undefined ? [] : Array.isArray(spec) ? spec : [spec];
	for (const s of specs) expand(s, 0);
	if (!specs.length && parent) add(parent);
	return { candidates: out, notes };
}
