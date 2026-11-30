import type { Static } from "typebox";
import { Type } from "typebox";
import { readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { MAX_DOC_BYTES, MAX_WALK_ENTRIES } from "../../constants.ts";
import { baseNote, formatBytes, globToRegExp, isDirectoryPath, relPosix } from "../../substrate/paths.ts";
import { rootLabel, walkRoots } from "../../substrate/roots.ts";
import { walk } from "../../substrate/walk.ts";
import type { WalkOptions } from "../../substrate/walk.ts";

// ---------------------------------------------------------------------------
// outline
// ---------------------------------------------------------------------------

export interface OutlineRule {
	regex: RegExp;
	kind: string;
	group?: number;
	/** Markdown: the captured run length becomes the heading level. */
	kindGroup?: number;
	/** INI/TOML: `[Window][Debug]` nests as `Window.Debug`, matching action=data. */
	normalize?: boolean;
}

export interface OutlineSymbol {
	line: number;
	indent: number;
	kind: string;
	name: string;
}

export interface OutlineLanguage {
	rules: OutlineRule[];
	/** indent: depth 1 keeps unindented declarations. all: depth is ignored (JSON, INI, Markdown). */
	depthMode: "indent" | "all";
	/** Brace languages track scopes, so locals inside a function body never enter the outline. */
	braces: boolean;
}

/** Matches a call-shaped regex but is a statement, not a declaration. */
export const NOT_A_NAME = new Set([
	"if", "for", "while", "switch", "catch", "return", "else", "do", "new", "delete", "sizeof",
	"decltype", "static_assert", "case", "default", "throw", "try", "co_return", "co_await", "co_yield",
]);

/** Statements that start like a declaration (`return foo(`), so a declaration rule must skip them. */
export const STATEMENT_START = "return|if|for|while|switch|catch|else|do|new|delete|throw|case|default|co_return|co_await|co_yield|static_assert|sizeof|decltype|goto";

export const CPP_OUTLINE: OutlineRule[] = [
	{ regex: /^\s*(?:export\s+)?module\s+([\w.:]+)\s*;/, kind: "module" },
	{ regex: /^\s*(?:export\s+)?import\s+([\w.:]+)\s*;/, kind: "import" },
	{ regex: /^\s*(?:export\s+)?namespace\s+([\w:]+)/, kind: "namespace" },
	{ regex: /^\s*(?:export\s+)?(?:template\s*<.*>\s*)?(?:class|struct|union)\s+([A-Za-z_]\w*)/, kind: "type" },
	{ regex: /^\s*(?:export\s+)?enum(?:\s+class)?\s+([A-Za-z_]\w*)/, kind: "enum" },
	{ regex: /^\s*(?:export\s+)?using\s+([A-Za-z_]\w*)\s*=/, kind: "alias" },
	{ regex: /^\s*typedef\b[^;]*?\b([A-Za-z_]\w*)\s*;/, kind: "alias" },
	{ regex: /^\s*#\s*define\s+([A-Za-z_]\w*)/, kind: "macro" },
	// Declarations and definitions: a return type before the name, and the line closes with `;` or `{`.
	{
		regex: new RegExp(
			`^\\s*(?!(?:${STATEMENT_START})\\b)(?:export\\s+)?(?:[\\w:]+(?:<[^>]*>)?[\\s*&]+)+[*&]*(?:[\\w:]+::)?([A-Za-z_]\\w*)\\s*\\([^;{}]*\\)\\s*(?:const)?\\s*(?:noexcept)?\\s*(?:override)?\\s*(?:final)?\\s*(?:->\\s*[\\w:<>,*&\\s]+)?(?:;|\\{)?\\s*$`,
		),
		kind: "fn",
	},
	// Constructors, destructors and other `Name(...)` forms a return-type rule cannot see.
	{ regex: /^\s*(?:export\s+)?(?:explicit\s+|constexpr\s+|inline\s+)*(~[A-Za-z_]\w*|[A-Z]\w*)\s*\([^;{}]*\)\s*(?:noexcept)?\s*(?:;|\{|:)/, kind: "ctor" },
];

/** Interface units enumerate members; implementation files would also report every local. */
export const CPP_FIELDS: OutlineRule[] = [
	{
		regex: new RegExp(
			`^\\s*(?!(?:${STATEMENT_START})\\b)(?:static\\s+|constexpr\\s+|inline\\s+|mutable\\s+|thread_local\\s+)*(?:[\\w:]+(?:<[^>]*>)?[\\s*&]+)+\\**([A-Za-z_]\\w*)\\s*(?::\\s*[\\w<>,*&\\s]+)?(?:=\\s*[^;]*)?;`,
		),
		kind: "data",
	},
];

export const TS_OUTLINE: OutlineRule[] = [
	{ regex: /^\s*(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class" },
	{ regex: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: "interface" },
	{ regex: /^\s*(?:export\s+)?(?:type|enum)\s+([A-Za-z_$][\w$]*)/, kind: "type" },
	{ regex: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: "fn" },
	{ regex: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/, kind: "value" },
	{ regex: /^\s*(?:public|private|protected|static|async|readonly|override|get|set)\s+([A-Za-z_$][\w$]*)\s*\(/, kind: "method" },
	{ regex: /^\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*[:{]/, kind: "method" },
];

export const PYTHON_OUTLINE: OutlineRule[] = [
	{ regex: /^\s*class\s+([A-Za-z_]\w*)/, kind: "class" },
	{ regex: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: "fn" },
];

export const POWERSHELL_OUTLINE: OutlineRule[] = [
	{ regex: /^\s*function\s+([\w-]+)/i, kind: "fn" },
	{ regex: /^\s*(?:class|enum)\s+([A-Za-z_]\w*)/i, kind: "type" },
];

export const MARKDOWN_OUTLINE: OutlineRule[] = [
	{ regex: /^(#{1,6})\s+(.+?)\s*#*\s*$/, kind: "h", group: 2, kindGroup: 1 },
];

export const JSON_OUTLINE: OutlineRule[] = [{ regex: /^\s*"([^"\\]{1,120})"\s*:/, kind: "key" }];

export const INI_OUTLINE: OutlineRule[] = [
	{ regex: /^\s*\[(.+?)\]\s*$/, kind: "section", normalize: true },
	{ regex: /^\s*([\w.\-]+)\s*=/, kind: "key" },
];

export const TOML_OUTLINE: OutlineRule[] = [
	{ regex: /^\s*\[\[(.+?)\]\]\s*$/, kind: "table[]", normalize: true },
	{ regex: /^\s*\[(.+?)\]\s*$/, kind: "table", normalize: true },
	{ regex: /^\s*([\w.\-]+)\s*=/, kind: "key" },
];

export const CMAKE_OUTLINE: OutlineRule[] = [
	{ regex: /^\s*(?:function|macro)\s*\(\s*([A-Za-z_]\w*)/i, kind: "fn" },
	{ regex: /^\s*(?:add_library|add_executable|add_custom_target|add_test|project)\s*\(\s*([A-Za-z_]\w*)/i, kind: "target" },
	{ regex: /^\s*set\s*\(\s*([A-Za-z_]\w*)/i, kind: "var" },
];

export const C_LIKE_EXTENSIONS = [
	"cpp", "cc", "cxx", "c", "h", "hpp", "hh", "hxx", "cppm", "ixx", "m", "mm",
	"cs", "java", "kt", "swift", "rs", "go",
];

/** Interface units enumerate members; implementation units would also report every local. */
export const C_INTERFACE_EXTENSIONS = ["h", "hpp", "hh", "hxx", "cppm", "ixx", "cs", "java", "kt"];

export function outlineLanguage(rel: string): OutlineLanguage | undefined {
	const name = basename(rel).toLowerCase();
	if (name === "cmakelists.txt") return { rules: CMAKE_OUTLINE, depthMode: "all", braces: false };
	const ext = extname(name).slice(1);
	if (C_LIKE_EXTENSIONS.includes(ext)) {
		const rules = C_INTERFACE_EXTENSIONS.includes(ext) ? [...CPP_OUTLINE, ...CPP_FIELDS] : CPP_OUTLINE;
		return { rules, depthMode: "indent", braces: true };
	}
	switch (ext) {
		case "py":
		case "pyi":
			return { rules: PYTHON_OUTLINE, depthMode: "indent", braces: false };
		case "ts":
		case "tsx":
		case "js":
		case "jsx":
		case "mjs":
		case "cjs":
			return { rules: TS_OUTLINE, depthMode: "indent", braces: true };
		case "md":
		case "markdown":
			return { rules: MARKDOWN_OUTLINE, depthMode: "all", braces: false };
		case "json":
			return { rules: JSON_OUTLINE, depthMode: "all", braces: false };
		case "toml":
			return { rules: TOML_OUTLINE, depthMode: "all", braces: false };
		case "ini":
		case "cfg":
		case "conf":
			return { rules: INI_OUTLINE, depthMode: "all", braces: false };
		case "cmake":
			return { rules: CMAKE_OUTLINE, depthMode: "all", braces: false };
		case "ps1":
			return { rules: POWERSHELL_OUTLINE, depthMode: "indent", braces: true };
		default:
			return undefined;
	}
}

export type OutlineScope = "type" | "fn" | "neutral";

export interface OutlineResult {
	symbols: OutlineSymbol[];
	/** Scopes still open at end of file: brace tracking lost a brace, so the outline may be short. */
	unclosed: number;
}

/**
 * Blank out comments, strings and raw/template literals while keeping every
 * newline, so line numbers survive and a brace inside a shader or a commented
 * block cannot move the scope stack. Masking the whole file rather than one
 * line at a time is what makes multi-line C block comments, C++ raw strings and
 * backtick template literals safe.
 */
export function maskSourceLines(allLines: string[]): string[] {
	const text = allLines.join("\n");
	const out = text.split("");
	const blank = (from: number, to: number): void => {
		for (let index = from; index < to && index < text.length; index += 1) {
			if (text[index] !== "\n") out[index] = " ";
		}
	};
	let index = 0;
	while (index < text.length) {
		const char = text[index];
		if (char === "/" && text[index + 1] === "*") {
			const end = text.indexOf("*/", index + 2);
			const stop = end < 0 ? text.length : end + 2;
			blank(index, stop);
			index = stop;
			continue;
		}
		if (char === "/" && text[index + 1] === "/") {
			const end = text.indexOf("\n", index);
			const stop = end < 0 ? text.length : end;
			blank(index, stop);
			index = stop;
			continue;
		}
		if (char === "R" && text[index + 1] === '"') {
			const open = text.indexOf("(", index + 2);
			if (open >= 0 && open - index <= 20) {
				const terminator = `)${text.slice(index + 2, open)}"`;
				const end = text.indexOf(terminator, open + 1);
				const stop = end < 0 ? text.length : end + terminator.length;
				blank(index, stop);
				index = stop;
				continue;
			}
		}
		if (char === '"' || char === "'" || char === "`") {
			let cursor = index + 1;
			while (cursor < text.length) {
				if (text[cursor] === "\\") {
					cursor += 2;
					continue;
				}
				if (text[cursor] === char) break;
				if (char !== "`" && text[cursor] === "\n") break;
				cursor += 1;
			}
			const stop = Math.min(cursor + 1, text.length);
			blank(index, stop);
			index = stop;
			continue;
		}
		index += 1;
	}
	return out.join("").split("\n");
}

export function enclosingScope(scopes: OutlineScope[]): OutlineScope {
	const parent = scopes[scopes.length - 1];
	return parent === "fn" || parent === "type" ? "fn" : "neutral";
}

/** Open minus close parens: positive means the line continues into the next one. */
export function parenBalance(masked: string): number {
	let balance = 0;
	for (const char of masked) {
		if (char === "(") balance += 1;
		else if (char === ")") balance -= 1;
	}
	return balance;
}

/**
 * Join a signature spread over several lines (common for long parameter lists)
 * into one logical row, keeping the first line number. The joined text is what
 * the rules and the brace counter see, so a multi-line signature is not lost.
 */
export function joinContinuations(
	allLines: string[],
	maskedLines: string[],
): Array<{ line: number; text: string; masked: string }> {
	const rows: Array<{ line: number; text: string; masked: string }> = [];
	let index = 0;
	while (index < allLines.length) {
		const start = index;
		let text = allLines[index];
		let masked = maskedLines[index];
		let balance = parenBalance(masked);
		while (balance > 0 && index + 1 < allLines.length && index - start < 8) {
			index += 1;
			text = `${text} ${allLines[index].trim()}`;
			masked = `${masked} ${maskedLines[index].trim()}`;
			balance += parenBalance(maskedLines[index]);
			if (/[;{]\s*$/.test(maskedLines[index])) break;
		}
		rows.push({ line: start + 1, text, masked });
		index += 1;
	}
	return rows;
}

export function lineOpenScope(masked: string, matched: OutlineSymbol | undefined, scopes: OutlineScope[]): OutlineScope {
	if (matched) {
		if (matched.kind === "type" || matched.kind === "enum") return "type";
		if (matched.kind === "fn" || matched.kind === "ctor" || matched.kind === "method") return "fn";
	}
	const brace = masked.indexOf("{");
	if (brace < 0) return enclosingScope(scopes);
	// `registerTool({` opens an object literal; `f(...) {` opens a body.
	if (parenBalance(masked.slice(0, brace)) > 0) return enclosingScope(scopes);
	if (masked.slice(0, brace).includes("(")) return "fn";
	return enclosingScope(scopes);
}

export function applyBraces(masked: string, scopes: OutlineScope[], openScope: OutlineScope): void {
	let first = true;
	for (const char of masked) {
		if (char === "}") {
			scopes.pop();
			continue;
		}
		if (char !== "{") continue;
		scopes.push(first ? openScope : enclosingScope(scopes));
		first = false;
	}
}

export function matchOutlineRule(text: string, rules: OutlineRule[]): { kind: string; name: string } | undefined {
	for (const rule of rules) {
		const match = rule.regex.exec(text);
		if (!match) continue;
		const raw = (match[rule.group ?? 1] ?? "").trim();
		const name = rule.normalize ? raw.replace(/\]\[/g, ".") : raw;
		if (!name || NOT_A_NAME.has(name)) return undefined;
		const suffix = rule.kindGroup ? String(match[rule.kindGroup].length) : "";
		return { kind: `${rule.kind}${suffix}`, name };
	}
	return undefined;
}

/**
 * Brace languages: a declaration inside a function body is a local, so the scope
 * stack decides whether a line belongs in the outline at all. Depth then means
 * nesting in types: 1 stops at namespace level, 2 includes members. Rules match
 * the real text (names must survive), braces come from the masked text.
 */
export function outlineBraceSymbols(allLines: string[], language: OutlineLanguage, depth: number): OutlineResult {
	const symbols: OutlineSymbol[] = [];
	const scopes: OutlineScope[] = [];
	const maskedLines = maskSourceLines(allLines);
	for (const row of joinContinuations(allLines, maskedLines)) {
		if (row.masked.trim() === "") continue;
		const indent = /^[ \t]*/.exec(allLines[row.line - 1])?.[0].length ?? 0;
		const insideFunction = scopes[scopes.length - 1] === "fn";
		const insideType = scopes.includes("type");
		const matched = matchOutlineRule(row.text, language.rules);
		// Locals stay out; a method shorthand inside a function body is still a declaration worth listing.
		const allowed = matched !== undefined && (!insideFunction || matched.kind === "method") && !(depth < 2 && insideType);
		if (matched && allowed) symbols.push({ line: row.line, indent, kind: matched.kind, name: matched.name });
		applyBraces(row.masked, scopes, lineOpenScope(row.masked, matched, scopes));
	}
	return { symbols, unclosed: scopes.length };
}

export function outlineSymbols(allLines: string[], language: OutlineLanguage, depth: number): OutlineResult {
	if (language.braces) return outlineBraceSymbols(allLines, language, depth);
	const symbols: OutlineSymbol[] = [];
	for (let index = 0; index < allLines.length; index += 1) {
		const text = allLines[index];
		if (text.trim() === "") continue;
		const indent = /^[ \t]*/.exec(text)?.[0].length ?? 0;
		if (language.depthMode === "indent" && depth < 2 && indent > 0) continue;
		const matched = matchOutlineRule(text, language.rules);
		if (matched) symbols.push({ line: index + 1, indent, kind: matched.kind, name: matched.name });
	}
	return { symbols, unclosed: 0 };
}

export function summarizeKinds(symbols: OutlineSymbol[]): string {
	const counts = new Map<string, number>();
	for (const symbol of symbols) counts.set(symbol.kind, (counts.get(symbol.kind) ?? 0) + 1);
	return [...counts.entries()]
		.sort((left, right) => right[1] - left[1])
		.slice(0, 6)
		.map(([kind, count]) => `${kind}:${count}`)
		.join(" ");
}

export function renderOutlineTable(
	rel: string,
	lineCount: number,
	scopeLabel: string,
	symbols: OutlineSymbol[],
	limit: number,
	unclosed: number,
): string {
	const shown = symbols.slice(0, limit);
	const width = Math.min(10, Math.max(4, ...shown.map((symbol) => symbol.kind.length)));
	const body = shown
		.map((symbol) => {
			const nest = symbol.indent > 0 && scopeLabel.startsWith("depth 2") ? "  " : "";
			return `${String(symbol.line).padStart(5)}  ${symbol.kind.padEnd(width)}  ${nest}${symbol.name}`;
		})
		.join("\n");
	const more = symbols.length > shown.length ? `\n... ${symbols.length - shown.length} more symbol(s) (raise limit).` : "";
	const note = unclosed > 0 ? `\nnote: ${unclosed} unclosed scope(s) at end of file; this outline may be incomplete.` : "";
	return `${rel}  (${lineCount} lines, ${symbols.length} symbol(s), ${scopeLabel})\n${body}${more}${note}`;
}

/** JSON/INI/TOML/Markdown/CMake rules do not nest, so depth would be a lie there. */
export function outlineScopeLabel(language: OutlineLanguage, depth: number): string {
	return language.depthMode === "all" ? "all depths" : `depth ${depth}`;
}

export function outlineSingleFile(cwd: string, base: string, file: string, depth: number, limit: number): string {
	const rel = relPosix(base, file);
	const language = outlineLanguage(file);
	if (!language) return `${rel}: no outline rules for this file type; use read, or clice_query document-symbols for C/C++.`;
	let text: string;
	try {
		if (statSync(file).size > MAX_DOC_BYTES) {
			return `${rel}: larger than ${formatBytes(MAX_DOC_BYTES)} (${relPosix(cwd, file)}); read it in ranges instead.`;
		}
		text = readFileSync(file, "utf8");
	} catch (error) {
		return `${rel}: cannot read (${(error as Error).message})`;
	}
	const allLines = text.split(/\r?\n/);
	const { symbols, unclosed } = outlineSymbols(allLines, language, depth);
	if (symbols.length === 0) return `${rel}: no symbols matched at ${outlineScopeLabel(language, depth)} (try depth 2).`;
	return renderOutlineTable(rel, allLines.length, outlineScopeLabel(language, depth), symbols, limit, unclosed);
}

export function actionOutline(
	cwd: string,
	roots: string[],
	base: string,
	pattern: string | undefined,
	depth: number,
	limit: number,
	options: WalkOptions,
): string {
	if (roots.length === 1 && !isDirectoryPath(roots[0])) return outlineSingleFile(cwd, base, roots[0], depth, limit);

	const matcher = pattern ? globToRegExp(pattern) : undefined;
	const { entries, capped } = walkRoots(roots, { ...options, maxDepth: 20, includeDirs: false });
	const files = entries
		.filter((entry) => !entry.dir)
		.filter((entry) => (matcher ? matcher.test(entry.rel) || matcher.test(basename(entry.rel)) : outlineLanguage(entry.abs) !== undefined))
		.sort((left, right) => left.rel.localeCompare(right.rel));
	if (files.length === 0) return `No outline-able files under ${rootLabel(cwd, roots)}.`;

	const rows: Array<{ rel: string; lines: number; symbols: number; kinds: string }> = [];
	let skipped = 0;
	let unclosed = 0;
	for (const file of files) {
		const language = outlineLanguage(file.abs);
		if (!language) continue;
		let text: string;
		try {
			if (statSync(file.abs).size > MAX_DOC_BYTES) {
				skipped += 1;
				continue;
			}
			text = readFileSync(file.abs, "utf8");
		} catch {
			skipped += 1;
			continue;
		}
		const allLines = text.split(/\r?\n/);
		const result = outlineSymbols(allLines, language, depth);
		if (result.unclosed > 0) unclosed += 1;
		if (result.symbols.length === 0) continue;
		rows.push({ rel: relPosix(base, file.abs), lines: allLines.length, symbols: result.symbols.length, kinds: summarizeKinds(result.symbols) });
	}
	if (rows.length === 0) return `No symbols found under ${rootLabel(cwd, roots)} at depth ${depth}.`;

	const shown = rows.slice(0, limit);
	const total = rows.reduce((sum, row) => sum + row.symbols, 0);
	const lines: string[] = [
		`${rows.length} file(s), ${total} symbol(s) at depth ${depth} under ${rootLabel(cwd, roots)}${baseNote(cwd, base)}`,
		"",
		"symbols    lines  path  kinds",
	];
	for (const row of shown) lines.push(`${String(row.symbols).padStart(7)}  ${String(row.lines).padStart(6)}  ${row.rel}  ${row.kinds}`);
	if (rows.length > shown.length) lines.push(`... ${rows.length - shown.length} more file(s) (raise limit).`);
	if (unclosed > 0) lines.push("", `note: ${unclosed} file(s) ended with an unclosed scope; their outlines may be incomplete.`);
	if (skipped > 0) lines.push("", `note: ${skipped} unreadable or oversized file(s) skipped.`);
	if (capped) lines.push(`note: walk stopped at ${MAX_WALK_ENTRIES} entries.`);
	return lines.join("\n");
}

