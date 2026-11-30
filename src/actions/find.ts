import { Type } from "typebox";
import { basename, join } from "node:path";

import { baseNote, binaryVersion, fdSkipArgs, globToRegExp, isDirectoryPath, rebaseOutput, relPosix } from "../substrate/paths.ts";
import { walk } from "../substrate/walk.ts";
import type { RunBinary } from "../substrate/paths.ts";
import type { WalkOptions } from "../substrate/walk.ts";

export function searchPathArgs(cwd: string, root: string): string[] {
	const rel = relPosix(cwd, root);
	return rel === "." ? [] : [rel];
}

/** Separate options from positional paths so a directory named "-foo" cannot become a flag. */
export function positionalArgs(pathArgs: string[]): string[] {
	return pathArgs.length === 0 ? [] : ["--", ...pathArgs];
}

export async function actionFind(
	run: RunBinary,
	cwd: string,
	root: string,
	base: string,
	pattern: string,
	kind: "file" | "dir",
	limit: number,
	options: WalkOptions,
): Promise<string> {
	const glob = pattern || "*";
	const label = kind === "dir" ? "dir" : "file";
	const matcher = globToRegExp(glob);

	// fd rejects a file as a search path with exit 1, which would read as "no matches".
	if (!isDirectoryPath(root)) {
		const hit = kind === "file" && (matcher.test(basename(root)) || matcher.test(root));
		if (!hit) return `No ${label} matches for "${glob}" in ${relPosix(cwd, root)}.`;
		return `1 ${label} match(es) for "${glob}"${baseNote(cwd, base)}:\n${relPosix(base, root)}`;
	}

	const pathArgs = positionalArgs(searchPathArgs(cwd, root));

	if (await binaryVersion(run, "fd") !== undefined) {
		const args = ["--hidden", "--glob", glob, "--type", kind === "dir" ? "d" : "f"];
		if (options.includeIgnored) args.push("--no-ignore");
		args.push(...fdSkipArgs(options.includeIgnored));
		for (const pattern of options.exclude ?? []) args.push("--exclude", pattern);
		args.push(...pathArgs);
		const result = await run("fd", args, cwd, true);
		if (!result.ok) return `fd failed: ${result.text}`;
		const matches = result.text
			.split(/\r?\n/)
			.filter(Boolean)
			.map((entry) => rebaseOutput(base, cwd, entry))
			.sort((left, right) => left.localeCompare(right));
		if (matches.length === 0) return `No ${label} matches for "${glob}" in ${relPosix(cwd, root)}.`;
		const more = matches.length > limit ? `\n... ${matches.length - limit} more matches.` : "";
		return `${matches.length} ${label} match(es) for "${glob}"${baseNote(cwd, base)}:\n${matches.slice(0, limit).join("\n")}${more}`;
	}

	const { entries } = walk(root, { ...options, maxDepth: 20, includeDirs: true });
	const matches = entries
		.filter((entry) => (kind === "dir" ? entry.dir : !entry.dir))
		.filter((entry) => matcher.test(entry.rel) || matcher.test(basename(entry.rel)))
		.map((entry) => relPosix(base, entry.abs));
	if (matches.length === 0) return `No ${label} matches for "${glob}" in ${relPosix(cwd, root)}.`;
	const more = matches.length > limit ? `\n... ${matches.length - limit} more matches.` : "";
	return `${matches.length} ${label} match(es) for "${glob}"${baseNote(cwd, base)}:\n${matches.slice(0, limit).join("\n")}${more}`;
}

