import { baseNote, binaryVersion, rebaseOutput, relPosix, rgSkipArgs } from "../substrate/paths.ts";
import { rootLabel, rootsPathArgs } from "../substrate/roots.ts";
import { rgText } from "../describe/text.ts";

import type { RunBinary } from "../substrate/paths.ts";
import type { RgText } from "../describe/text.ts";


// ---------------------------------------------------------------------------
// grep
// ---------------------------------------------------------------------------

export interface GrepOptions {
	glob: string[];
	context: number;
	ignoreCase: boolean;
	limit: number;
	words: boolean;
	fileType?: string;
	count: boolean;
	filesWithMatches: boolean;
	includeIgnored: boolean;
	exclude: string[];
}

export function countResult(
	label: string,
	pattern: string,
	rows: Array<{ path: string; count: number }>,
	limit: number,
): string {
	if (rows.length === 0) return `No matches for /${pattern}/ in ${label}.`;
	const sorted = [...rows].sort((left, right) => right.count - left.count || left.path.localeCompare(right.path));
	const total = sorted.reduce((sum, row) => sum + row.count, 0);
	const shown = sorted.slice(0, limit);
	const more = sorted.length > shown.length ? `\n... ${sorted.length - shown.length} more files.` : "";
	const body = shown.map((row) => `${String(row.count).padStart(5)}  ${row.path}`).join("\n");
	return `${sorted.length} file(s), ${total} match(es) for /${pattern}/ in ${label}:\n${body}${more}`;
}

interface GrepLine {
	number: number;
	text: RgText;
	match: boolean;
}

/** Rank context by distance to a match in the same file, then by source order. */
function nearestContext(files: Iterable<GrepLine[]>, limit: number): Set<GrepLine> {
	const byDistance = new Map<number, GrepLine[]>();
	for (const file of files) {
		const matches = file.filter((line) => line.match).map((line) => line.number);
		let next = 0;
		for (const line of file) {
			if (line.match) {
				next++;
				continue;
			}
			const distance = Math.min(line.number - (matches[next - 1] ?? -Infinity), (matches[next] ?? Infinity) - line.number);
			const bucket = byDistance.get(distance);
			if (bucket) bucket.push(line);
			else byDistance.set(distance, [line]);
		}
	}
	const selected = new Set<GrepLine>();
	for (const distance of [...byDistance.keys()].sort((a, b) => a - b)) {
		for (const line of byDistance.get(distance)!) {
			selected.add(line);
			if (selected.size === limit) return selected;
		}
	}
	return selected;
}

function lineCount(count: number, kind: "match" | "context"): string {
	return `${count} ${kind} line${count === 1 ? "" : "s"}`;
}

export function renderGrepLines(cwd: string, base: string, output: string, pattern: string, limit: number): string | undefined {
	const budget = Math.max(0, Math.floor(limit));
	let matches = 0;
	let context = 0;
	const files = new Map<string, GrepLine[]>();
	// rg emits source-ordered records and already merges overlapping context windows.
	for (const record of output.split("\n")) {
		if (!record) continue;
		const { type, data } = JSON.parse(record) as {
			type: string; data: { path: RgText; lines: RgText; line_number: number };
		};
		if (type !== "match" && type !== "context") continue;
		const match = type === "match";
		if (match) {
			matches++;
			if (matches > budget) continue;
		} else {
			context++;
			if (matches >= budget) continue;
		}
		const path = rgText(data.path);
		const line = { number: data.line_number, text: data.lines, match };
		const file = files.get(path);
		if (file) file.push(line);
		else files.set(path, [line]);
	}
	if (matches === 0) return undefined;

	const shownMatches = Math.min(matches, budget);
	const shownContext = Math.min(context, budget - shownMatches);
	const selected = shownContext > 0 && shownContext < context ? nearestContext(files.values(), shownContext) : undefined;
	const blocks: string[] = [];
	for (const [path, file] of files) {
		const lines: string[] = [];
		for (const line of file) {
			if (!line.match && (shownContext === 0 || (selected && !selected.has(line)))) continue;
			const text = rgText(line.text).replace(/\r?\n$/, "");
			lines.push(`${line.match ? "> " : "  "}${line.number}  ${text}`);
		}
		if (lines.length) blocks.push(`${rebaseOutput(base, cwd, path)}\n${lines.join("\n")}`);
	}

	const summary = lineCount(matches, "match") + (context > 0 ? ` + ${lineCount(context, "context")}` : "");
	const header = `${summary} for /${pattern}/${baseNote(cwd, base)}:`;
	const omitted: string[] = [];
	if (matches > shownMatches) omitted.push(lineCount(matches - shownMatches, "match"));
	if (context > shownContext) omitted.push(lineCount(context - shownContext, "context"));
	const body = blocks.length > 0 ? `\n${blocks.join("\n\n")}` : "";
	const footer = omitted.length > 0 ? `\n... ${omitted.join(" and ")} omitted (raise limit).` : "";
	return `${header}${body}${footer}`;
}

/** `path:count` from --count-matches; a bare number is the single-file fallback. */
export function parseCountLine(line: string, fallback: string): { path: string; count: number } | undefined {
	const match = /^(.*):(\d+)$/.exec(line);
	if (match) return { path: match[1] === "" ? fallback : match[1], count: Number(match[2]) };
	if (/^\d+$/.test(line)) return { path: fallback, count: Number(line) };
	return undefined;
}

export async function actionGrep(
	run: RunBinary,
	cwd: string,
	roots: string[],
	base: string,
	pattern: string,
	options: GrepOptions,
): Promise<string> {
	if (await binaryVersion(run, "rg") === undefined) return "repo grep requires ripgrep (rg) on PATH.";
	const label = rootLabel(cwd, roots);
	const common = ["--no-config", "--hidden", "--sort", "path"];
	if (options.ignoreCase) common.push("--ignore-case");
	if (options.words) common.push("--word-regexp");
	if (options.fileType) common.push("--type", options.fileType);
	for (const glob of options.glob) common.push("--glob", glob);
	for (const glide of options.exclude) common.push("--glob", `!${glide}`);
	common.push(...rgSkipArgs(options.includeIgnored));

	const pathArgs = rootsPathArgs(cwd, roots);

	if (options.filesWithMatches) {
		const args = ["--files-with-matches", "--color", "never", ...common, "--regexp", pattern, ...pathArgs];
		const result = await run("rg", args, cwd, true);
		if (!result.ok) return `rg failed: ${result.text}`;
		const files = result.text
			.split(/\r?\n/)
			.filter(Boolean)
			.map((entry) => rebaseOutput(base, cwd, entry))
			.sort((left, right) => left.localeCompare(right));
		if (files.length === 0) return `No files match /${pattern}/ in ${label}.`;
		const more = files.length > options.limit ? `\n... ${files.length - options.limit} more files (raise limit).` : "";
		return `${files.length} file(s) match /${pattern}/ in ${label}${baseNote(cwd, base)}:\n${files.slice(0, options.limit).join("\n")}${more}`;
	}

	if (options.count) {
		const args = ["--count-matches", "--with-filename", "--color", "never", ...common, "--regexp", pattern, ...pathArgs];
		const result = await run("rg", args, cwd, true);
		if (!result.ok) return `rg failed: ${result.text}`;
		const fallback = relPosix(cwd, roots[0]);
		const rows = result.text
			.split(/\r?\n/)
			.filter(Boolean)
			.map((line) => parseCountLine(line, fallback))
			.filter((row): row is { path: string; count: number } => row !== undefined)
			.map((row) => ({ path: rebaseOutput(base, cwd, row.path), count: row.count }));
		return countResult(label, pattern, rows, options.limit);
	}

	const args = ["--json", ...common];
	if (options.context > 0) args.push("--context", String(options.context));
	args.push("--regexp", pattern, ...pathArgs);
	const result = await run("rg", args, cwd, true);
	if (!result.ok) return `rg failed: ${result.text}`;
	return renderGrepLines(cwd, base, result.text, pattern, options.limit)
		?? `No matches for /${pattern}/ in ${label}.`;
}
