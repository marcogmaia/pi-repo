import { join } from "node:path";

import { positionalArgs } from "../actions/find.ts";
import { toStringList } from "../pi/schema.ts";
import { isInsidePath, normalizePath, pathKey, relPosix } from "./paths.ts";
import { walk } from "./walk.ts";
import type { WalkEntry, WalkOptions, WalkResult } from "./walk.ts";

// ---------------------------------------------------------------------------
// multi-root queries
// ---------------------------------------------------------------------------

/** Drop a root that another root already contains, so rg cannot count the same file twice. */
export function pruneRoots(roots: string[]): string[] {
	const kept: string[] = [];
	for (const root of roots) {
		if (kept.some((other) => isInsidePath(other, root))) continue;
		for (let index = kept.length - 1; index >= 0; index -= 1) {
			if (isInsidePath(root, kept[index])) kept.splice(index, 1);
		}
		kept.push(root);
	}
	return kept;
}

/** Roots for one query: explicit `paths` when given, otherwise the single inspected path. */
export function resolveRoots(cwd: string, paths: string[] | undefined, fallback: string): string[] {
	const explicit = toStringList(paths).map((entry) => normalizePath(cwd, entry));
	return explicit.length > 0 ? pruneRoots(explicit) : [fallback];
}

/**
 * Positional paths for rg. Always explicit, even for a sole ".": rg treats a
 * missing path as "read stdin", which silently returns nothing in a pipe.
 */
export function rootsPathArgs(cwd: string, roots: string[]): string[] {
	return positionalArgs(roots.map((root) => relPosix(cwd, root)));
}

export function rootLabel(cwd: string, roots: string[]): string {
	return roots.map((root) => relPosix(cwd, root)).join(", ");
}

/** Walk several roots as one entry list, dropping files reachable from more than one root. */
export function walkRoots(roots: string[], options: WalkOptions): WalkResult {
	if (roots.length === 1) return walk(roots[0], options);
	const seen = new Set<string>();
	const entries: WalkEntry[] = [];
	let capped = false;
	for (const root of roots) {
		const result = walk(root, options);
		capped = capped || result.capped;
		for (const entry of result.entries) {
			const key = pathKey(entry.abs);
			if (seen.has(key)) continue;
			seen.add(key);
			entries.push(entry);
		}
	}
	return { entries, capped };
}

/** Fixed-width table cell: right-padded, or clipped with a tilde so long values cannot shift columns. */
export function padCell(text: string, width: number): string {
	return text.length > width ? `${text.slice(0, width - 1)}~` : text.padEnd(width);
}

export function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

