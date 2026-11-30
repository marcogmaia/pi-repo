import { Type } from "typebox";
import { Buffer } from "node:buffer";
import { join } from "node:path";

import { baseNote, binaryVersion, rebaseOutput, relPosix, rgSkipArgs } from "../substrate/paths.ts";
import { rootLabel, rootsPathArgs } from "../substrate/roots.ts";
import type { RunBinary } from "../substrate/paths.ts";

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

export type RgText = { text: string } | { bytes: string };

export function rgText(value: RgText): string {
	return "text" in value ? value.text : Buffer.from(value.bytes, "base64").toString("utf8");
}

export function renderGrepLines(cwd: string, base: string, output: string, pattern: string, limit: number): string | undefined {
	let matches = 0;
	let total = 0;
	const lines: string[] = [];
	for (const record of output.split("\n")) {
		if (!record) continue;
		const { type, data } = JSON.parse(record) as {
			type: string; data: { path: RgText; lines: RgText; line_number: number };
		};
		if (type !== "match" && type !== "context") continue;
		if (type === "match") matches++;
		total++;
		if (lines.length >= limit) continue;
		const separator = type === "match" ? ":" : "-";
		const path = rebaseOutput(base, cwd, rgText(data.path));
		const text = rgText(data.lines).replace(/\r?\n$/, "");
		lines.push(`${path}${separator}${data.line_number}${separator}${text}`);
	}
	if (matches === 0) return undefined;
	const context = total > matches ? ` + ${total - matches} context line(s)` : "";
	const more = total > lines.length ? `\n... ${total - lines.length} more lines (raise limit).` : "";
	return `${matches} match line(s)${context} for /${pattern}/${baseNote(cwd, base)}:\n${lines.join("\n")}${more}`;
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

