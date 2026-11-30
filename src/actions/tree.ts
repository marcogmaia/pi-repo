import { basename, join } from "node:path";

import { MAX_WALK_ENTRIES } from "../constants.ts";
import { relPosix } from "../substrate/paths.ts";
import { walk } from "../substrate/walk.ts";
import type { WalkOptions } from "../substrate/walk.ts";

// ---------------------------------------------------------------------------
// tree + find
// ---------------------------------------------------------------------------

export function actionTree(
	cwd: string,
	root: string,
	depth: number,
	includeDirs: boolean,
	limit: number,
	options: WalkOptions,
): string {
	const { entries, capped } = walk(root, { ...options, maxDepth: depth, includeDirs });
	if (entries.length === 0) return `${relPosix(cwd, root)} is empty or only contains skipped directories.`;

	// walk() only descends to `depth` but lists files at every depth it reaches, so filter here.
	const sorted = entries
		.filter((entry) => entry.rel.split("/").length <= depth)
		.sort((left, right) => left.rel.localeCompare(right.rel));
	if (sorted.length === 0) return `${relPosix(cwd, root)} has no entries at depth ${depth}.`;
	const lines: string[] = [`${relPosix(cwd, root)}/`];
	for (const entry of sorted.slice(0, limit)) {
		const indent = "  ".repeat(entry.rel.split("/").length);
		lines.push(`${indent}${basename(entry.rel)}${entry.dir ? "/" : ""}`);
	}
	if (sorted.length > limit) lines.push(`... ${sorted.length - limit} more entries (raise limit or lower depth).`);
	if (capped) lines.push(`note: walk stopped at ${MAX_WALK_ENTRIES} entries.`);
	return lines.join("\n");
}

