import type { Dirent } from "node:fs";
import { readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { ALWAYS_SKIP_DIRS, CODE_EXTENSIONS, MAX_WALK_ENTRIES, SKIP_DIRS } from "../constants.ts";
import { globToRegExp, pathKey, relPosix } from "./paths.ts";

import type { IgnoreIndex } from "./ignore.ts";


// ---------------------------------------------------------------------------
// walking
// ---------------------------------------------------------------------------

export interface WalkEntry {
	abs: string;
	rel: string;
	dir: boolean;
}

export interface WalkOptions {
	maxDepth: number;
	includeDirs?: boolean;
	includeIgnored?: boolean;
	exclude?: string[];
	ignoreIndex?: IgnoreIndex;
}

export interface WalkResult {
	entries: WalkEntry[];
	capped: boolean;
}

export function classifyEntry(item: Dirent, abs: string): { dir: boolean; recurse: boolean } | undefined {
	if (item.isDirectory()) return { dir: true, recurse: true };
	if (item.isSymbolicLink()) {
		// Listed but never descended: a link cycle cannot trap the walk.
		try {
			return { dir: statSync(abs).isDirectory(), recurse: false };
		} catch {
			return undefined;
		}
	}
	return { dir: false, recurse: false };
}

export function walk(root: string, options: WalkOptions): WalkResult {
	const entries: WalkEntry[] = [];
	const excludeMatchers = (options.exclude ?? []).map(globToRegExp);
	const includeIgnored = options.includeIgnored ?? false;
	const ignoreIndex = includeIgnored ? undefined : options.ignoreIndex;
	const stack: Array<{ abs: string; depth: number }> = [{ abs: root, depth: 0 }];
	let capped = false;

	while (stack.length > 0) {
		const current = stack.pop();
		if (!current) break;
		let items: Dirent[];
		try {
			items = readdirSync(current.abs, { withFileTypes: true });
		} catch {
			continue;
		}
		items.sort((left, right) => left.name.localeCompare(right.name));
		for (const item of items) {
			if (entries.length >= MAX_WALK_ENTRIES) {
				capped = true;
				break;
			}
			const abs = join(current.abs, item.name);
			const rel = relPosix(root, abs);
			const kind = classifyEntry(item, abs);
			if (!kind) continue;
			if (kind.dir && ALWAYS_SKIP_DIRS.has(item.name)) continue;
			if (kind.dir && !includeIgnored && SKIP_DIRS.has(item.name)) continue;
			if (excludeMatchers.some((matcher) => matcher.test(rel) || matcher.test(item.name))) continue;
			if (ignoreIndex) {
				const key = pathKey(abs);
				const allowed = kind.dir ? ignoreIndex.dirs.has(key) : ignoreIndex.files.has(key);
				if (!allowed) continue;
			}
			if (kind.dir) {
				if (current.depth + 1 > options.maxDepth) continue;
				if (options.includeDirs ?? true) entries.push({ abs, rel, dir: true });
				if (kind.recurse) stack.push({ abs, depth: current.depth + 1 });
				continue;
			}
			entries.push({ abs, rel, dir: false });
		}
	}
	return { entries, capped };
}

export function extensionCounts(entries: WalkEntry[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const entry of entries) {
		if (entry.dir) continue;
		const name = basename(entry.rel).toLowerCase();
		const dot = name.lastIndexOf(".");
		const ext = dot > 0 ? name.slice(dot + 1) : "";
		if (!ext || !CODE_EXTENSIONS.has(ext)) continue;
		counts.set(ext, (counts.get(ext) ?? 0) + 1);
	}
	return counts;
}

export function formatCounts(counts: Map<string, number>, max = 8): string {
	const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, max);
	return sorted.map(([ext, count]) => `${ext}:${count}`).join(" ");
}

export function dedupe(items: string[]): string[] {
	return [...new Set(items)];
}

