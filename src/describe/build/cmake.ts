import type { Static } from "typebox";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { relPosix, toPosix } from "../../substrate/paths.ts";

// ---------------------------------------------------------------------------
// CMake parsing
// ---------------------------------------------------------------------------

export interface CmakeTarget {
	kind: string;
	name: string;
	links: string[];
	includes: string[];
}

export interface CmakeSubdir {
	raw: string;
	resolved?: string;
}

export interface CmakeParse {
	targets: CmakeTarget[];
	subdirs: CmakeSubdir[];
	linkOnly: Array<{ name: string; links: string[] }>;
}

export const LINK_KEYWORDS = new Set([
	"PUBLIC",
	"PRIVATE",
	"INTERFACE",
	"debug",
	"optimized",
	"general",
	"SYSTEM",
	"BEFORE",
	"AFTER",
]);

export const LIBRARY_KINDS = new Set(["STATIC", "SHARED", "MODULE", "OBJECT", "INTERFACE", "UNKNOWN"]);

export function stripCmakeComments(text: string): string {
	let out = "";
	let inQuote = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (inQuote) {
			out += char;
			if (char === "\\") {
				out += text[index + 1] ?? "";
				index += 1;
				continue;
			}
			if (char === '"') inQuote = false;
			continue;
		}
		if (char === '"') {
			inQuote = true;
			out += char;
			continue;
		}
		if (char === "#") {
			const bracket = /^#\[(=*)\[/.exec(text.slice(index));
			if (bracket) {
				const close = `]${bracket[1]}]`;
				const end = text.indexOf(close, index);
				index = end === -1 ? text.length : end + close.length - 1;
				continue;
			}
			while (index < text.length && text[index] !== "\n") index += 1;
			out += "\n";
			continue;
		}
		out += char;
	}
	return out;
}

export function readBalanced(text: string, start: number): { text: string; end: number } | undefined {
	let depth = 1;
	let index = start;
	let inQuote = false;
	while (index < text.length) {
		const char = text[index];
		if (inQuote) {
			if (char === "\\") {
				index += 2;
				continue;
			}
			if (char === '"') inQuote = false;
			index += 1;
			continue;
		}
		if (char === '"') {
			inQuote = true;
			index += 1;
			continue;
		}
		if (char === "(") depth += 1;
		else if (char === ")") {
			depth -= 1;
			if (depth === 0) return { text: text.slice(start, index), end: index + 1 };
		}
		index += 1;
	}
	return undefined;
}

export function splitCmakeArgs(text: string): string[] {
	const args: string[] = [];
	let current = "";
	let inQuote = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (inQuote) {
			if (char === "\\") {
				current += text[index + 1] ?? "";
				index += 1;
				continue;
			}
			if (char === '"') {
				inQuote = false;
				continue;
			}
			current += char;
			continue;
		}
		if (char === '"') {
			inQuote = true;
			continue;
		}
		if (/\s/.test(char)) {
			if (current) {
				args.push(current);
				current = "";
			}
			continue;
		}
		current += char;
	}
	if (current) args.push(current);
	return args;
}

export function parseCmakeCalls(text: string): Array<{ name: string; args: string[] }> {
	const calls: Array<{ name: string; args: string[] }> = [];
	const commandRegex = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
	let match = commandRegex.exec(text);
	while (match) {
		const bodyStart = commandRegex.lastIndex;
		const block = readBalanced(text, bodyStart);
		if (block) calls.push({ name: match[1], args: splitCmakeArgs(block.text) });
		// Resume inside the argument list so nested commands (if/foreach) are seen too.
		commandRegex.lastIndex = bodyStart;
		match = commandRegex.exec(text);
	}
	return calls;
}

export function expandCmakeToken(token: string, vars: Map<string, string[]>): string {
	return token.replace(/\$\{([^}]+)\}/g, (_match, name: string) => {
		const values = vars.get(name);
		if (!values) return `<${name}>`;
		return values.join(";");
	});
}

export function cleanCmakeArgs(args: string[], vars: Map<string, string[]>): string[] {
	return args
		.map((arg) => expandCmakeToken(arg, vars))
		.filter((arg) => arg !== "")
		.flatMap((arg) => arg.split(";"))
		.filter((arg) => arg !== "");
}

/**
 * Resolve an include directory only when the token is a literal real path.
 * Variable and generator-expression tokens stay symbolic: a made-up source-relative
 * path from `<CMAKE_BINARY_DIR>/generated` reads as a directory that does not exist.
 */
export function resolveCmakeInclude(base: string, directory: string, token: string, vars: Map<string, string[]>): string {
	const expanded = expandCmakeToken(token, vars);
	if (token.includes("${") || expanded.startsWith("$<")) return expanded;
	if (isAbsolute(expanded)) return toPosix(expanded);
	return relPosix(base, resolve(directory, expanded));
}

export function parseCmake(base: string, file: string): CmakeParse {
	let text = "";
	try {
		text = stripCmakeComments(readFileSync(file, "utf8"));
	} catch {
		return { targets: [], subdirs: [], linkOnly: [] };
	}

	const calls = parseCmakeCalls(text);
	const vars = new Map<string, string[]>();
	for (const call of calls) {
		if (call.name.toLowerCase() === "set" && call.args.length >= 1) vars.set(call.args[0], call.args.slice(1));
	}

	const targets: CmakeTarget[] = [];
	const linkOnly = new Map<string, string[]>();
	const subdirs: CmakeSubdir[] = [];
	const directory = dirname(file);

	const findTarget = (name: string): CmakeTarget | undefined => targets.find((target) => target.name === name);

	for (const call of calls) {
		const command = call.name.toLowerCase();
		if (call.args.length === 0) continue;

		if (command === "add_library" || command === "add_executable") {
			const name = cleanCmakeArgs([call.args[0]], vars)[0];
			if (!name) continue;
			const rest = cleanCmakeArgs(call.args.slice(1), vars);
			const kind = describeTargetKind(command, rest);
			targets.push({ kind: kind.kind, name, links: kind.aliasOf ? [kind.aliasOf] : [], includes: [] });
			continue;
		}

		if (command === "target_link_libraries") {
			const owner = cleanCmakeArgs([call.args[0]], vars)[0];
			if (!owner) continue;
			const links = cleanCmakeArgs(call.args.slice(1), vars).filter((token) => !LINK_KEYWORDS.has(token));
			const target = findTarget(owner);
			if (target) target.links.push(...links);
			else linkOnly.set(owner, [...(linkOnly.get(owner) ?? []), ...links]);
			continue;
		}

		if (command === "target_include_directories") {
			const owner = cleanCmakeArgs([call.args[0]], vars)[0];
			if (!owner) continue;
			const dirs = call.args
				.slice(1)
				.filter((token) => !LINK_KEYWORDS.has(token))
				.map((token) => resolveCmakeInclude(base, directory, token, vars));
			const target = findTarget(owner);
			if (target) target.includes.push(...dirs);
			continue;
		}

		if (command === "add_subdirectory") {
			const raw = call.args[0];
			const resolved =
				raw.includes("${") || isAbsolute(raw) ? undefined : relPosix(base, resolve(directory, raw));
			subdirs.push({ raw, resolved });
		}
	}

	return {
		targets,
		subdirs,
		linkOnly: [...linkOnly.entries()].map(([name, links]) => ({ name, links })),
	};
}

export function describeTargetKind(command: string, rest: string[]): { kind: string; aliasOf?: string } {
	const aliasIndex = rest.indexOf("ALIAS");
	if (aliasIndex >= 0) return { kind: "alias", aliasOf: rest[aliasIndex + 1] };
	if (rest.includes("IMPORTED")) return { kind: "imported" };
	const typeToken = rest.find((token) => LIBRARY_KINDS.has(token));
	const base = command === "add_executable" ? "executable" : "library";
	return { kind: typeToken ? `${base}:${typeToken}` : base };
}

