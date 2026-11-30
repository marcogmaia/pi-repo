import type { Static } from "typebox";
import { Type } from "typebox";
import { join } from "node:path";

import { baseNote, binaryVersion, rebaseOutput, rgSkipArgs } from "../../substrate/paths.ts";
import { escapeRegex, padCell, rootLabel, rootsPathArgs } from "../../substrate/roots.ts";
import { dedupe } from "../../substrate/walk.ts";
import type { RgText } from "../../actions/grep.ts";
import type { RunBinary } from "../../substrate/paths.ts";

// ---------------------------------------------------------------------------
// usage: one sweep over a list of names
// ---------------------------------------------------------------------------

export interface UsageHit {
	count: number;
	files: Map<string, number>;
	first?: { path: string; line: number };
	declared?: { path: string; line: number };
}

export interface UsageOptions {
	ignoreCase: boolean;
	glob: string[];
	fileType?: string;
	includeIgnored: boolean;
	exclude: string[];
	limit: number;
	topFiles: number;
}

/** Cheap "does this line declare the name" test, so a sweep can point at a definition and not a call. */
export function looksLikeDeclaration(text: string, name: string): boolean {
	const trimmed = text.trim();
	const escaped = escapeRegex(name);
	const typeLike = new RegExp(
		`^(?:export\\s+)?(?:template\\s*<.*>\\s*)?(?:class|struct|union|enum|namespace|interface|type|typedef|using|module|package)\\s+(?:[\\w:.]*\\.)?(?:[\\w:]*::)?${escaped}(?![\\w.])`,
	);
	if (typeLike.test(trimmed)) return true;
	const declaration = new RegExp(`^(?:export\\s+)?(?:[\\w:<>,\\[\\]*&]+\\s+)+[*&]*${escaped}(?:::\\w+)*\\s*\\(`);
	if (declaration.test(trimmed) && !trimmed.endsWith(";")) return true;
	const keyword = new RegExp(`^(?:export\\s+)?(?:def|function|func|fn|sub|class|const|let|var|static|public|private|protected)\\b[^=]*\\b${escaped}\\b`);
	return keyword.test(trimmed);
}

export function usagePattern(names: string[], ignoreCase: boolean): string {
	// Longest first so "GetWorldCache" wins over "GetWorld" in the alternation.
	const ordered = [...names].sort((left, right) => right.length - left.length);
	// Boundary per alternative: one operator<< must not turn every other name into a substring count.
	const body = ordered
		.map((name) => (/^\w/.test(name) && /\w$/.test(name) ? `\\b${escapeRegex(name)}\\b` : escapeRegex(name)))
		.join("|");
	return ignoreCase ? `(?i)(?:${body})` : `(?:${body})`;
}

export function collectUsageStats(
	output: string,
	cwd: string,
	base: string,
	names: string[],
	ignoreCase: boolean,
): Map<string, UsageHit> {
	// Exact names first: a case-sensitive sweep must not fold Foo and foo into one row.
	const exact = new Set(names);
	const byLower = ignoreCase ? new Map(names.map((name) => [name.toLowerCase(), name])) : undefined;
	const stats = new Map<string, UsageHit>(names.map((name) => [name, { count: 0, files: new Map() }]));
	for (const record of output.split("\n")) {
		if (!record) continue;
		const parsed = JSON.parse(record) as {
			type: string;
			data: { path: RgText; lines: RgText; line_number: number; submatches?: Array<{ match: RgText }> };
		};
		if (parsed.type !== "match") continue;
		const path = rebaseOutput(base, cwd, rgText(parsed.data.path));
		const text = rgText(parsed.data.lines).replace(/\r?\n$/, "");
		for (const submatch of parsed.data.submatches ?? []) {
			const raw = rgText(submatch.match);
			const name = exact.has(raw) ? raw : byLower?.get(raw.toLowerCase());
			if (name === undefined) continue;
			const hit = stats.get(name);
			if (!hit) continue;
			hit.count += 1;
			if (!hit.first) hit.first = { path, line: parsed.data.line_number };
			if (!hit.declared && looksLikeDeclaration(text, name)) hit.declared = { path, line: parsed.data.line_number };
			hit.files.set(path, (hit.files.get(path) ?? 0) + 1);
		}
	}
	return stats;
}

export function renderUsageTable(names: string[], stats: Map<string, UsageHit>): string[] {
	const width = Math.min(38, Math.max(4, ...names.map((name) => name.length)));
	const lines = [`${padCell("name", width)}  count  files  at`];
	for (const name of names) {
		const hit = stats.get(name);
		const where = hit?.declared ?? hit?.first;
		const at = where ? `${hit?.declared ? "" : "~"}${where.path}:${where.line}` : "-";
		lines.push(`${padCell(name, width)}  ${String(hit?.count ?? 0).padStart(5)}  ${String(hit?.files.size ?? 0).padStart(5)}  ${at}`);
	}
	return lines;
}

export function renderUsageTopFiles(names: string[], stats: Map<string, UsageHit>, topFiles: number, limit: number): string[] {
	const lines = ["", "top files:"];
	let shown = 0;
	for (const name of names) {
		const hit = stats.get(name);
		if (!hit || hit.count === 0) continue;
		if (shown >= limit) {
			lines.push(`... limit ${limit} name(s) reached (raise limit).`);
			break;
		}
		const ranked = [...hit.files.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
		lines.push(`  ${name}: ${ranked.slice(0, topFiles).map(([path, count]) => `${count}x ${path}`).join(", ")}`);
		shown += 1;
	}
	return lines;
}

export async function actionUsage(
	run: RunBinary,
	cwd: string,
	roots: string[],
	base: string,
	names: string[],
	options: UsageOptions,
): Promise<string> {
	if (await binaryVersion(run, "rg") === undefined) return "repo usage requires ripgrep (rg) on PATH.";
	const unique = dedupe(names.map((name) => name.trim()).filter(Boolean));
	if (unique.length === 0) return "usage needs names: [\"symbolA\", \"symbolB\"].";
	if (unique.length > 60) return `usage takes at most 60 names (got ${unique.length}); split the list.`;

	// No --sort: aggregation happens in JS, and sorting serialises rg's search.
	const common = ["--no-config", "--hidden", "--json"];
	if (options.ignoreCase) common.push("--ignore-case");
	if (options.fileType) common.push("--type", options.fileType);
	for (const pattern of options.glob) common.push("--glob", pattern);
	for (const pattern of options.exclude) common.push("--glob", `!${pattern}`);
	common.push(...rgSkipArgs(options.includeIgnored));

	const args = [...common, "--regexp", usagePattern(unique, options.ignoreCase), ...rootsPathArgs(cwd, roots)];
	const result = await run("rg", args, cwd, true);
	if (!result.ok) return `rg failed: ${result.text}`;

	const stats = collectUsageStats(result.text, cwd, base, unique, options.ignoreCase);
	const totalMatches = [...stats.values()].reduce((sum, hit) => sum + hit.count, 0);
	const totalFiles = new Set([...stats.values()].flatMap((hit) => [...hit.files.keys()])).size;
	const missing = unique.filter((name) => (stats.get(name)?.count ?? 0) === 0);

	const lines: string[] = [
		`usage: ${unique.length} name(s) in ${rootLabel(cwd, roots)}  -  ${totalMatches} match(es), ${totalFiles} file(s)${baseNote(cwd, base)}`,
		"",
		...renderUsageTable(unique, stats),
	];
	if (missing.length > 0) lines.push("", `no match: ${missing.join(", ")}`);
	if (totalMatches > 0) lines.push(...renderUsageTopFiles(unique, stats, options.topFiles, options.limit));
	lines.push("", "~ = first match, not a verified definition; use clice_query definition for C/C++.");
	return lines.join("\n");
}

