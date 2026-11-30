import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Buffer } from "node:buffer";
import { statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { ALWAYS_SKIP_DIRS, BINARY_SNIFF_BYTES, MAX_OUTPUT_CHARS, MAX_PROCESS_BYTES, PROCESS_TIMEOUT_MS, SKIP_DIRS } from "../constants.ts";
import { walk } from "./walk.ts";

// ---------------------------------------------------------------------------
// path + process helpers
// ---------------------------------------------------------------------------

export function normalizePath(cwd: string, input?: string): string {
	if (!input || input.trim() === "") return cwd;
	const clean = input.startsWith("@") ? input.slice(1) : input;
	return isAbsolute(clean) ? clean : resolve(cwd, clean);
}

export function toPosix(p: string): string {
	return p.split("\\").join("/");
}

export function relPosix(cwd: string, abs: string): string {
	const rel = toPosix(relative(cwd, abs));
	return rel === "" ? "." : rel;
}

/** Case-folded absolute key, so git's listing and the walk agree on case-insensitive filesystems. */
export function pathKey(abs: string): string {
	const posix = toPosix(abs);
	const foldCase = process.platform === "win32" || process.platform === "darwin";
	return foldCase ? posix.toLowerCase() : posix;
}

export function isDirectoryPath(abs: string): boolean {
	try {
		return statSync(abs).isDirectory();
	} catch {
		return false;
	}
}

/** True when abs is base itself or lives under it, using the platform's case rules. */
export function isInsidePath(base: string, abs: string): boolean {
	const baseKey = pathKey(base).replace(/\/+$/, "");
	const absKey = pathKey(abs);
	return absKey === baseKey || absKey.startsWith(`${baseKey}/`);
}

/**
 * Path as shown to the model. Default base is the inspected path, which keeps
 * repeated directory prefixes out of the output; relativeTo: "cwd" restores
 * paths that paste straight into read/edit.
 */
export function computeBase(cwd: string, target: string, relativeTo: "path" | "cwd"): string {
	if (relativeTo === "cwd") return cwd;
	return isDirectoryPath(target) ? target : cwd;
}

/** Tell the model when display paths are not cwd-relative. */
export function baseNote(cwd: string, base: string): string {
	const rel = relPosix(cwd, base);
	return rel === "." ? "" : ` (paths relative to ${rel})`;
}

/** Re-base a path printed by rg/fd (cwd-relative) onto the display base. */
export function rebaseOutput(base: string, cwd: string, printed: string): string {
	const trimmed = printed.replace(/^\.\//, "");
	const abs = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
	const rel = relPosix(base, abs);
	return /[\\/]$/.test(printed) && rel !== "." ? `${rel}/` : rel;
}

/** rg globs are anchored at the search root, so each skip name needs the nested form too. */
export function rgSkipArgs(includeIgnored: boolean): string[] {
	const args: string[] = [];
	for (const dir of ALWAYS_SKIP_DIRS) args.push("--glob", `!${dir}/**`, "--glob", `!**/${dir}/**`);
	if (includeIgnored) {
		args.push("--no-ignore");
		return args;
	}
	for (const dir of SKIP_DIRS) args.push("--glob", `!${dir}/**`, "--glob", `!**/${dir}/**`);
	return args;
}

/** fd excludes match the bare name at any depth, so one entry per skip name is enough. */
export function fdSkipArgs(includeIgnored: boolean): string[] {
	const args: string[] = [];
	for (const dir of ALWAYS_SKIP_DIRS) args.push("--exclude", dir);
	if (includeIgnored) return args;
	for (const dir of SKIP_DIRS) args.push("--exclude", dir);
	return args;
}

export function truncate(text: string, limit = MAX_OUTPUT_CHARS): string {
	if (text.length <= limit) return text;
	const lastNewline = text.lastIndexOf("\n", limit);
	const cutOnLine = lastNewline > limit * 0.6;
	const kept = cutOnLine ? text.slice(0, lastNewline) : text.slice(0, limit);
	const omitted = text.slice(kept.length);
	const omittedLines = omitted.split("\n").length - 1;
	const lineNote = cutOnLine ? "" : " (one long line, cut mid-line)";
	return `${kept}\n... output truncated${lineNote}: ${omittedLines} lines, ${omitted.length} chars omitted. Narrow the query: pass path, pattern, exclude, or a lower limit.`;
}

export function formatBytes(bytes: number): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${unit === 0 ? String(value) : value.toFixed(1)} ${units[unit]}`;
}

export function isBinaryBuffer(buffer: Buffer): boolean {
	const limit = Math.min(buffer.length, BINARY_SNIFF_BYTES);
	for (let index = 0; index < limit; index += 1) {
		if (buffer[index] === 0) return true;
	}
	return false;
}

export type BinaryResult = { ok: boolean; text: string };
export type RunBinary = (command: string, args: string[], cwd: string, allowNoMatches?: boolean) => Promise<BinaryResult>;

export function createRunner(pi: ExtensionAPI, signal?: AbortSignal): RunBinary {
	return async (command, args, cwd, allowNoMatches = false) => {
		signal?.throwIfAborted();
		const result = await pi.exec(command, args, {
			cwd, signal, timeout: PROCESS_TIMEOUT_MS, maxBuffer: MAX_PROCESS_BYTES,
		});
		signal?.throwIfAborted();
		if (result.truncated) return { ok: false, text: "output exceeded the subprocess limit; narrow the scope" };
		if (result.killed) return { ok: false, text: `timed out after ${PROCESS_TIMEOUT_MS / 1000}s` };
		const stderr = result.stderr.trim();
		// Only search calls opt in; Pi can also report spawn failures as code 1, with diagnostics.
		if (result.code === 0 || (allowNoMatches && result.code === 1 && !stderr)) {
			return { ok: true, text: result.stdout };
		}
		return { ok: false, text: stderr || `exited with code ${result.code}` };
	};
}

export const versionCache = new Map<string, string>();

export async function binaryVersion(run: RunBinary, name: string): Promise<string | undefined> {
	const cached = versionCache.get(name);
	if (cached !== undefined) return cached;
	const result = await run(name, ["--version"], process.cwd());
	if (!result.ok) return undefined;
	const version = result.text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
	versionCache.set(name, version);
	return version;
}

export function globToRegExp(glob: string): RegExp {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const char = glob[i];
		if (char === "*") {
			if (glob[i + 1] === "*") {
				out += ".*";
				i++;
				if (glob[i + 1] === "/") i++;
			} else {
				out += "[^/]*";
			}
		} else if (char === "?") {
			out += "[^/]";
		} else if ("\\^$.|+()[]{}".includes(char)) {
			out += `\\${char}`;
		} else {
			out += char;
		}
	}
	return new RegExp(`^${out}$`, "i");
}

