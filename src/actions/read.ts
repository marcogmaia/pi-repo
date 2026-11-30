import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { formatBytes, isBinaryBuffer, normalizePath, relPosix } from "../substrate/paths.ts";

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------

export interface ReadOptions {
	start: number;
	limit: number;
	around?: string;
	before: number;
	after: number;
	ignoreCase: boolean;
}

export function numberLine(index: number, text: string): string {
	return `${String(index + 1).padStart(5)}  ${text}`;
}

export function mergeRanges(ranges: Array<{ from: number; to: number }>): Array<{ from: number; to: number }> {
	const sorted = [...ranges].sort((left, right) => left.from - right.from);
	const merged: Array<{ from: number; to: number }> = [];
	for (const range of sorted) {
		const last = merged[merged.length - 1];
		if (last && range.from <= last.to + 1) {
			last.to = Math.max(last.to, range.to);
			continue;
		}
		merged.push({ ...range });
	}
	return merged;
}

export function renderAround(label: string, allLines: string[], options: ReadOptions): string {
	let regex: RegExp;
	try {
		regex = new RegExp(options.around ?? "", options.ignoreCase ? "gi" : "g");
	} catch (error) {
		return `${label}: invalid around regex (${(error as Error).message})`;
	}

	const ranges: Array<{ from: number; to: number }> = [];
	for (let index = 0; index < allLines.length; index++) {
		regex.lastIndex = 0;
		if (!regex.test(allLines[index])) continue;
		ranges.push({
			from: Math.max(0, index - options.before),
			to: Math.min(allLines.length - 1, index + options.after),
		});
	}
	if (ranges.length === 0) return `${label}: no match for /${options.around}/ (${allLines.length} lines)`;

	const lines: string[] = [`${label} (${allLines.length} lines, ${ranges.length} match(es))`];
	let shown = 0;
	for (const range of mergeRanges(ranges)) {
		if (shown >= options.limit) break;
		if (shown > 0) lines.push("        ...");
		for (let index = range.from; index <= range.to; index++) {
			if (shown >= options.limit) {
				lines.push(`        ... limit ${options.limit} lines reached; raise limit for more windows.`);
				break;
			}
			lines.push(numberLine(index, allLines[index]));
			shown += 1;
		}
	}
	return lines.join("\n");
}

export function actionRead(cwd: string, paths: string[], options: ReadOptions): string {
	if (paths.length === 0) return "Pass at least one path.";
	const blocks: string[] = [];

	for (const rawPath of paths) {
		const abs = normalizePath(cwd, rawPath);
		const rel = relPosix(cwd, abs);
		let buffer: Buffer;
		try {
			buffer = readFileSync(abs);
		} catch (error) {
			blocks.push(`${rel}: cannot read (${(error as Error).message})`);
			continue;
		}
		if (isBinaryBuffer(buffer)) {
			blocks.push(`${rel} (binary, ${formatBytes(buffer.length)}), not shown`);
			continue;
		}
		const allLines = buffer.toString("utf8").split(/\r?\n/);

		if (options.around) {
			blocks.push(renderAround(rel, allLines, options));
			continue;
		}

		const from = Math.max(0, options.start - 1);
		const slice = allLines.slice(from, from + options.limit);
		const clipped = from + options.limit < allLines.length;
		const numbered = slice.map((line, index) => numberLine(from + index, line));
		blocks.push(
			`${rel} (${allLines.length} lines${clipped ? `, showing ${from + 1}-${from + slice.length}` : ""})\n${numbered.join("\n")}`,
		);
	}
	return blocks.join("\n\n");
}

