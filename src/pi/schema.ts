import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import type { Static } from "typebox";
import { Type } from "typebox";
import { relative } from "node:path";

import { buildIgnoreIndex } from "../substrate/ignore.ts";
import type { IgnoreIndex } from "../substrate/ignore.ts";
import type { RunBinary } from "../substrate/paths.ts";
import type { WalkOptions } from "../substrate/walk.ts";

// ---------------------------------------------------------------------------
// shared setup + tool definition
// ---------------------------------------------------------------------------

export function toStringList(value: string[] | undefined): string[] {
	return (value ?? []).filter((entry) => typeof entry === "string" && entry.trim() !== "");
}

export async function buildWalkOptions(run: RunBinary, target: string, includeIgnored: boolean, exclude: string[]): Promise<WalkOptions> {
	const options: WalkOptions = { maxDepth: 8, includeDirs: true, includeIgnored, exclude, ignoreIndex: undefined };
	if (!includeIgnored) options.ignoreIndex = await buildIgnoreIndex(run, target);
	return options;
}

export const repoParameters = Type.Object({
	action: StringEnum(
		["overview", "modules", "presets", "tree", "find", "grep", "outline", "usage", "read", "changes", "diff", "size", "data", "docs", "env"] as const,
	),
	path: Type.Optional(Type.String({ description: "Directory or file relative to the session cwd. Default: cwd. For read, use path only for a single file." })),
	paths: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"grep/outline/usage/data: several roots searched in one call, e.g. ['src','docs','scripts']; paths print cwd-relative. read/diff: explicit paths resolved from the session cwd. Use either path or paths, not both.",
		}),
	),
	from: Type.Optional(Type.String({ description: "diff: old endpoint (Git revision, :index, or :worktree). Supply with to. Omit both for unstaged changes." })),
	to: Type.Optional(Type.String({ description: "diff: new endpoint (Git revision, :index, or :worktree). Supply with from. Use HEAD to :worktree for all tracked changes." })),
	staged: Type.Optional(Type.Boolean({ description: "diff: legacy shortcut; true means HEAD to :index, false means :index to :worktree. Do not combine with from/to." })),
	pattern: Type.Optional(
		Type.String({
			description:
				"find: glob (default '*'). outline/data: glob over the files to include (default: every outline-able file, or .json/.ini/.toml). grep: regex. read+around: no effect.",
		}),
	),
	glob: Type.Optional(
		Type.Array(Type.String(), {
			description: "grep/usage: only search files matching these globs (prefix ! to exclude), e.g. ['*.h','!external/**'].",
		}),
	),
	kind: Type.Optional(StringEnum(["file", "dir"] as const, { description: "find: entry kind (default file)." })),
	fileType: Type.Optional(Type.String({ description: "grep/usage: ripgrep --type filter, e.g. 'cpp', 'py'." })),
	words: Type.Optional(Type.Boolean({ description: "grep: match whole words only." })),
	count: Type.Optional(Type.Boolean({ description: "grep: report match counts per file instead of matching lines." })),
	filesWithMatches: Type.Optional(Type.Boolean({ description: "grep: list only the files that contain a match, one per line." })),
	names: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"usage: symbols or text to sweep in one call; returns per-name counts, files and best location. Up to 60 names.",
		}),
	),
	keys: Type.Optional(
		Type.Array(Type.String(), {
			description: "data: key paths (e.g. 'gui.title') to check for presence across the matched files; omit for a full inventory.",
		}),
	),
	lines: Type.Optional(Type.Boolean({ description: "size: add per-file line counts and the longest files." })),
	depth: Type.Optional(
		Type.Number({
			description:
				"tree: max depth (default 2). outline: 1 = declarations outside type bodies, 2 = members too (default); outlines of JSON/INI/TOML/Markdown/CMake are not depth-limited.",
		}),
	),
	start: Type.Optional(Type.Number({ description: "read: first line, 1-based (default 1)." })),
	limit: Type.Optional(
		Type.Number({
			description:
				"Max lines/entries returned; per file for read. Defaults: tree/modules/docs/outline 200, find/grep/usage 60, read 80, changes 60 per group, size 15, data 80.",
		}),
	),
	context: Type.Optional(Type.Number({ description: "grep: context lines around matches (default 0)." })),
	ignoreCase: Type.Optional(
		Type.Boolean({ description: "grep/usage: case-insensitive match. read: case-insensitive around pattern." }),
	),
	includeDirs: Type.Optional(Type.Boolean({ description: "tree: include directories (default true)." })),
	includeIgnored: Type.Optional(
		Type.Boolean({
			description:
				"Include gitignored paths and the built-in skip list (build, out, node_modules, .clice, ...). Default false.",
		}),
	),
	relativeTo: Type.Optional(
		StringEnum(["path", "cwd"] as const, {
			description:
				"Print paths relative to the inspected path (default, shorter output) or to the session cwd (pasteable into read/edit).",
		}),
	),
	exclude: Type.Optional(
		Type.Array(Type.String(), {
			description: "Glob patterns to skip, matched against the path and the bare file name; applies to walks (tree, find, outline, data) and to grep/usage.",
		}),
	),
	around: Type.Optional(
		Type.String({ description: "read: show windows around matches of this regex instead of start/limit." }),
	),
	before: Type.Optional(Type.Number({ description: "read+around: lines of context before a match (default 5)." })),
	after: Type.Optional(Type.Number({ description: "read+around: lines of context after a match (default 5)." })),
});

export type RepoParams = Static<typeof repoParameters>;

export const WALK_ACTIONS = new Set(["overview", "modules", "tree", "find", "size", "docs", "outline", "data"]);
