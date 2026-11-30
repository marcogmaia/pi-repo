import { Buffer } from "node:buffer";
import { readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

import { formatBytes, isBinaryBuffer, relPosix } from "../substrate/paths.ts";
import { walk } from "../substrate/walk.ts";
import type { WalkOptions } from "../substrate/walk.ts";

// ---------------------------------------------------------------------------
// size
// ---------------------------------------------------------------------------

export const MAX_LINE_COUNT_BYTES = 8 * 1024 * 1024;
export const MAX_LINE_COUNT_FILES = 20_000;

/** Line counts per file, skipping binaries and very large files so one odd blob cannot stall the walk. */
export function countFileLines(rows: Array<{ rel: string; abs: string; bytes: number }>): {
	total: number;
	files: number;
	skipped: number;
	stopped: boolean;
	top: Array<{ rel: string; lines: number }>;
} {
	const counted: Array<{ rel: string; lines: number }> = [];
	let total = 0;
	let skipped = 0;
	let stopped = false;
	for (const row of rows) {
		if (counted.length >= MAX_LINE_COUNT_FILES) {
			stopped = true;
			break;
		}
		if (row.bytes > MAX_LINE_COUNT_BYTES) {
			skipped += 1;
			continue;
		}
		try {
			const buffer = readFileSync(row.abs);
			if (isBinaryBuffer(buffer)) {
				skipped += 1;
				continue;
			}
			let lines = 0;
			for (const byte of buffer) if (byte === 0x0a) lines += 1;
			if (buffer.length > 0 && buffer[buffer.length - 1] !== 0x0a) lines += 1;
			counted.push({ rel: row.rel, lines });
			total += lines;
		} catch {
			skipped += 1;
		}
	}
	return { total, files: counted.length, skipped, stopped, top: [...counted].sort((left, right) => right.lines - left.lines) };
}

export function actionSize(
	cwd: string,
	root: string,
	base: string,
	limit: number,
	options: WalkOptions,
	withLines: boolean,
): string {
	const { entries } = walk(root, { ...options, maxDepth: 20, includeDirs: false });
	const rows: Array<{ rel: string; abs: string; bytes: number }> = [];
	for (const entry of entries) {
		if (entry.dir) continue;
		try {
			rows.push({ rel: relPosix(base, entry.abs), abs: entry.abs, bytes: statSync(entry.abs).size });
		} catch {
			continue;
		}
	}
	if (rows.length === 0) return `No files under ${relPosix(cwd, root)}.`;

	const total = rows.reduce((sum, row) => sum + row.bytes, 0);
	const lines: string[] = [`repo: ${relPosix(cwd, root)}  (${rows.length} files, ${formatBytes(total)})`];

	const largest = [...rows].sort((left, right) => right.bytes - left.bytes).slice(0, limit);
	lines.push("", "largest:");
	for (const row of largest) lines.push(`  ${formatBytes(row.bytes).padStart(9)}  ${row.rel}`);

	const byExtension = new Map<string, { bytes: number; count: number }>();
	for (const row of rows) {
		const ext = extname(row.rel).slice(1).toLowerCase() || "(none)";
		const current = byExtension.get(ext) ?? { bytes: 0, count: 0 };
		byExtension.set(ext, { bytes: current.bytes + row.bytes, count: current.count + 1 });
	}
	const sortedExtensions = [...byExtension.entries()].sort((left, right) => right[1].bytes - left[1].bytes);
	lines.push("", "bytes by extension:");
	for (const [ext, info] of sortedExtensions.slice(0, 12)) {
		lines.push(`  ${ext.padEnd(10)} ${formatBytes(info.bytes).padStart(9)}  (${info.count} files)`);
	}

	if (withLines) {
		const counts = countFileLines(rows);
		const skipped = counts.skipped > 0 ? `, ${counts.skipped} skipped (binary or over ${formatBytes(MAX_LINE_COUNT_BYTES)})` : "";
		const stopped = counts.stopped ? `, stopped at ${MAX_LINE_COUNT_FILES} files` : "";
		lines.push("", `lines: ${counts.total} in ${counts.files} file(s)${skipped}${stopped}`, "", "longest:");
		for (const row of counts.top.slice(0, limit)) lines.push(`  ${String(row.lines).padStart(7)}  ${row.rel}`);
	}

	if (!options.includeIgnored) {
		lines.push("", "note: build outputs and gitignored paths are excluded; pass includeIgnored: true to include them.");
	}
	return lines.join("\n");
}

