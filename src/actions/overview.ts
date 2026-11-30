import { join } from "node:path";

import { MAX_WALK_ENTRIES } from "../constants.ts";
import { gitState } from "../describe/git.ts";
import { findManifests } from "../describe/manifests.ts";
import { relPosix } from "../substrate/paths.ts";
import { extensionCounts, formatCounts, walk } from "../substrate/walk.ts";
import type { IgnoreIndex } from "../substrate/ignore.ts";
import type { RunBinary } from "../substrate/paths.ts";
import type { WalkOptions } from "../substrate/walk.ts";

// ---------------------------------------------------------------------------
// overview
// ---------------------------------------------------------------------------

export async function actionOverview(run: RunBinary, cwd: string, root: string, base: string, options: WalkOptions): Promise<string> {
	const { entries, capped } = walk(root, { ...options, maxDepth: 8, includeDirs: true });
	const files = entries.filter((entry) => !entry.dir);
	const counts = extensionCounts(files);
	const manifests = findManifests(base, root, 3, options);

	const filterNote = options.includeIgnored ? "" : options.ignoreIndex ? ", gitignore applied" : "";
	const lines: string[] = [`repo: ${relPosix(cwd, root)}  (${files.length} files${filterNote})`];
	if (capped) lines.push(`note: walk stopped at ${MAX_WALK_ENTRIES} entries; counts are partial`);
	lines.push(...await gitState(run, root));

	if (manifests.length > 0) {
		lines.push("", "manifests:");
		for (const manifest of manifests.slice(0, 25)) {
			const detail = manifest.details.length > 0 ? `  ${manifest.details.join(" | ")}` : "";
			lines.push(`  ${manifest.file}  [${manifest.kind}]${detail}`);
		}
		if (manifests.length > 25) lines.push(`  ... ${manifests.length - 25} more`);
	}

	const topDirs = entries.filter((entry) => entry.dir && !entry.rel.includes("/")).map((entry) => entry.rel).sort();
	if (topDirs.length > 0) {
		lines.push("", "top-level:");
		for (const dir of topDirs) {
			const dirFiles = files.filter((entry) => entry.rel.startsWith(`${dir}/`));
			const summary = formatCounts(extensionCounts(dirFiles));
			lines.push(`  ${dir}/  ${dirFiles.length} files${summary ? `  (${summary})` : ""}`);
		}
	}

	if (counts.size > 0) {
		lines.push("", `code totals: ${formatCounts(counts, 12)}`);
	}
	return lines.join("\n");
}

