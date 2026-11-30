import { Type } from "typebox";
import { readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { MAX_DOC_BYTES, MAX_WALK_ENTRIES } from "../constants.ts";
import { baseNote, formatBytes, globToRegExp, isDirectoryPath, relPosix } from "../substrate/paths.ts";
import { padCell, rootLabel, walkRoots } from "../substrate/roots.ts";
import { dedupe, walk } from "../substrate/walk.ts";
import type { WalkEntry, WalkOptions } from "../substrate/walk.ts";

// ---------------------------------------------------------------------------
// data: JSON / INI / TOML key inventory
// ---------------------------------------------------------------------------

export const DATA_EXTENSIONS = new Set(["json", "ini", "cfg", "conf", "toml"]);
export const MAX_DATA_FILES = 400;
export const MAX_DATA_KEYS = 200;

export interface DataFile {
	rel: string;
	keys: Map<string, string>;
}

export function flattenDataValue(value: unknown, prefix: string, out: Map<string, string>, depth: number): void {
	if (depth > 24) return;
	if (Array.isArray(value)) {
		if (!prefix) return;
		const key = `${prefix}[]`;
		out.set(key, "array");
		for (const item of value) {
			if (item === null || typeof item !== "object") continue;
			out.set(key, "object");
			flattenDataValue(item, key, out, depth + 1);
		}
		return;
	}
	if (value !== null && typeof value === "object") {
		if (prefix) out.set(prefix, "object");
		for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
			flattenDataValue(child, prefix ? `${prefix}.${key}` : key, out, depth + 1);
		}
		return;
	}
	if (!prefix) return;
	out.set(prefix, value === null ? "null" : typeof value === "boolean" ? "bool" : typeof value === "number" ? "number" : "string");
}

export function tomlValueType(raw: string): string {
	const value = raw.trim();
	if (value === "") return "value";
	if (value.startsWith("\"") || value.startsWith("'")) return "string";
	if (value.startsWith("[")) return "array";
	if (value.startsWith("{")) return "table";
	if (value === "true" || value === "false") return "bool";
	if (/^[+-]?\d/.test(value)) return "number";
	return "value";
}

/** Section/key inventory for INI and TOML. `[Window][Debug]` nests as `Window.Debug`. */
export function parseSectionKeys(text: string, format: "ini" | "toml"): Map<string, string> {
	const out = new Map<string, string>();
	let section = "";
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (line === "" || line.startsWith(";") || line.startsWith("#") || line.startsWith("//")) continue;
		// TOML tables are written at column 0; an indented `[ ... ]` is an array element, not a header.
		const header = format === "toml" ? raw === line : true;
		const arrayTable = header ? /^\[\[(.+?)\]\]$/.exec(line) : null;
		if (arrayTable) {
			section = `${arrayTable[1].trim().replace(/\]\[/g, ".")}[]`;
			out.set(section, "table[]");
			continue;
		}
		const table = header ? /^\[(.+?)\]$/.exec(line) : null;
		if (table) {
			section = table[1].trim().replace(/\]\[/g, ".");
			out.set(section, "table");
			continue;
		}
		const pair = /^([\w.\-"'$]+)\s*=\s*(.*)$/.exec(line);
		if (!pair) continue;
		const key = section ? `${section}.${pair[1].trim()}` : pair[1].trim();
		out.set(key, format === "toml" ? tomlValueType(pair[2]) : "value");
	}
	return out;
}

export function dataKeys(abs: string): { keys: Map<string, string> } | { error: string } {
	const ext = extname(abs).slice(1).toLowerCase();
	let text: string;
	try {
		const size = statSync(abs).size;
		if (size > MAX_DOC_BYTES) return { error: `larger than ${formatBytes(MAX_DOC_BYTES)}, not parsed` };
		text = readFileSync(abs, "utf8");
	} catch (error) {
		return { error: (error as Error).message };
	}
	if (ext === "json") {
		try {
			const keys = new Map<string, string>();
			flattenDataValue(JSON.parse(text) as unknown, "", keys, 0);
			return { keys };
		} catch (error) {
			return { error: `invalid JSON (${(error as Error).message})` };
		}
	}
	if (ext === "toml") return { keys: parseSectionKeys(text, "toml") };
	if (DATA_EXTENSIONS.has(ext)) return { keys: parseSectionKeys(text, "ini") };
	return { error: `unsupported extension .${ext}` };
}

export function renderDataParity(loaded: DataFile[], requested: string[]): string[] {
	const lines = ["", `${padCell("key", 44)}  present  missing`];
	for (const key of requested) {
		const missing = loaded.filter((file) => !file.keys.has(key)).map((file) => file.rel);
		const present = `${loaded.length - missing.length}/${loaded.length}`;
		const detail = missing.length === 0
			? "-"
			: `${missing.slice(0, 4).join(", ")}${missing.length > 4 ? ` +${missing.length - 4}` : ""}`;
		lines.push(`${padCell(key, 44)}  ${present.padStart(7)}  ${detail}`);
	}
	return lines;
}

export function renderDataInventory(loaded: DataFile[], union: Map<string, { type: string; files: Set<string> }>, limit: number): string[] {
	const keys = [...union.keys()].sort((left, right) => left.localeCompare(right));
	const lines = ["", `${padCell("key", 48)}  ${padCell("type", 7)}  files`];
	for (const key of keys.slice(0, limit)) {
		const entry = union.get(key);
		lines.push(`${padCell(key, 48)}  ${padCell(entry?.type ?? "?", 7)}  ${entry?.files.size ?? 0}`);
	}
	if (keys.length > limit) lines.push(`... ${keys.length - limit} more key(s) (raise limit).`);
	if (loaded.length > 1) {
		const partial = keys.filter((key) => (union.get(key)?.files.size ?? 0) < loaded.length);
		lines.push("", `parity: ${partial.length} of ${keys.length} key(s) are not in every file`);
		for (const file of loaded.slice(0, 10)) {
			const missing = partial.filter((key) => !file.keys.has(key));
			const sample = missing.slice(0, 4).join(", ");
			const detail = sample ? `: ${sample}${missing.length > 4 ? " ..." : ""}` : "";
			lines.push(`  ${file.rel}  ${file.keys.size} key(s)  missing ${missing.length}${detail}`);
		}
	}
	return lines;
}

/** Data files for one query: the target itself when it is a file, otherwise a filtered walk. */
export function dataCandidates(
	cwd: string,
	roots: string[],
	pattern: string | undefined,
	options: WalkOptions,
): { files: WalkEntry[]; capped: boolean } {
	if (roots.length === 1 && !isDirectoryPath(roots[0])) {
		return { files: [{ abs: roots[0], rel: basename(roots[0]), dir: false }], capped: false };
	}
	const matcher = pattern ? globToRegExp(pattern) : undefined;
	const { entries, capped } = walkRoots(roots, { ...options, maxDepth: 20, includeDirs: false });
	const files = entries
		.filter((entry) => !entry.dir)
		.filter((entry) => {
			if (matcher) return matcher.test(entry.rel) || matcher.test(basename(entry.rel));
			return DATA_EXTENSIONS.has(extname(entry.rel).slice(1).toLowerCase());
		})
		.sort((left, right) => left.rel.localeCompare(right.rel))
		.slice(0, MAX_DATA_FILES);
	return { files, capped };
}

export function actionData(
	cwd: string,
	roots: string[],
	base: string,
	pattern: string | undefined,
	requested: string[],
	limit: number,
	options: WalkOptions,
): string {
	const { files, capped } = dataCandidates(cwd, roots, pattern, options);
	if (files.length === 0) {
		return `No data files${pattern ? ` matching "${pattern}"` : " (.json/.ini/.toml)"} under ${rootLabel(cwd, roots)}.`;
	}

	const loaded: DataFile[] = [];
	const problems: string[] = [];
	for (const file of files) {
		const result = dataKeys(file.abs);
		if ("error" in result) {
			problems.push(`${relPosix(base, file.abs)}: ${result.error}`);
			continue;
		}
		loaded.push({ rel: relPosix(base, file.abs), keys: result.keys });
	}
	if (loaded.length === 0) return [`No parseable data files under ${rootLabel(cwd, roots)}.`, ...problems].join("\n");

	const union = new Map<string, { type: string; files: Set<string> }>();
	for (const file of loaded) {
		for (const [key, type] of file.keys) {
			const entry = union.get(key) ?? { type, files: new Set<string>() };
			if (entry.type !== type) entry.type = "mixed";
			entry.files.add(file.rel);
			union.set(key, entry);
		}
	}

	const lines: string[] = [`data: ${loaded.length} file(s), ${union.size} distinct key(s) in ${rootLabel(cwd, roots)}${baseNote(cwd, base)}`];
	const wanted = dedupe(requested).slice(0, MAX_DATA_KEYS);
	if (wanted.length > 0) lines.push(...renderDataParity(loaded, wanted));
	else lines.push(...renderDataInventory(loaded, union, limit));
	if (requested.length > MAX_DATA_KEYS) lines.push("", `note: only the first ${MAX_DATA_KEYS} requested key(s) were checked.`);
	if (files.length >= MAX_DATA_FILES) lines.push("", `note: only the first ${MAX_DATA_FILES} files were read (narrow with pattern or path).`);
	if (capped) lines.push(`note: walk stopped at ${MAX_WALK_ENTRIES} entries.`);
	if (problems.length > 0) lines.push("", "skipped:", ...problems.slice(0, 8).map((problem) => `  ${problem}`));
	return lines.join("\n");
}

