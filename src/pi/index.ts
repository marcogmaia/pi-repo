/**
 * repo — one repo-inspection tool for every project, so the model does not
 * shell out for listings, searches, dependency or build-system questions.
 *
 * Actions:
 *   overview  stack/manifest detection, top-level layout, file counts, git state
 *   modules   CMake targets, links both directions, include dirs, subdirs
 *   presets   configure/build/test presets from CMakePresets.json
 *   tree      directory tree with depth limit
 *   find      glob file or directory search (fd, fs fallback)
 *   grep      regex search with matches grouped by file (requires ripgrep)
 *   outline   declaration/section outline of a file, or a symbol inventory of a tree
 *   usage     one sweep over many names: counts, files, best location (requires ripgrep)
 *   read      files with line ranges, or windows around a pattern
 *   changes   git staged/unstaged/untracked with per-file line deltas
 *   diff      Git changed-file list or scoped patch between revisions, index, or worktree
 *   size      largest files and bytes per extension, optionally with line counts
 *   data      JSON/INI/TOML key inventory and cross-file key parity
 *   docs      markdown title/section index for a docs tree
 *   env       tool availability and project markers
 *
 * Paths are printed repo-relative and posix. Walks honour .gitignore when the
 * tree is a git repository; includeIgnored: true disables both the ignore
 * filter and the built-in skip list (build, out, node_modules, ...).
 *
 * `paths` gives grep/usage/outline/data several explicit roots in one call; the
 * other actions stay single-root so their output has one display base.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";

import { actionChanges } from "../actions/changes.ts";
import { actionDiff } from "../actions/diff.ts";
import { actionDocs } from "../actions/docs.ts";
import { actionEnv } from "../actions/env.ts";
import { actionFind } from "../actions/find.ts";
import { actionGrep } from "../actions/grep.ts";
import { actionModules } from "../actions/modules.ts";
import { actionOverview } from "../actions/overview.ts";
import { actionRead } from "../actions/read.ts";
import { actionSize } from "../actions/size.ts";
import { actionTree } from "../actions/tree.ts";
import { actionPresets } from "../describe/build/presets.ts";
import { actionData } from "../describe/data.ts";
import { actionOutline } from "../describe/source/outline.ts";
import { actionUsage } from "../describe/source/usage.ts";
import { computeBase, normalizePath, relPosix, toStringList, truncate } from "../substrate/paths.ts";
import { resolveRoots } from "../substrate/roots.ts";
import { buildWalkOptions, repoParameters, WALK_ACTIONS } from "./schema.ts";
import { createRunner } from "./runner.ts";

import type { WalkOptions } from "../substrate/walk.ts";
import type { RepoParams } from "./schema.ts";


/** The schema constrains `relativeTo` at runtime; StringEnum erases it to `unknown` in the static type. */
function relativeToMode(value: unknown): "path" | "cwd" {
	return value === "cwd" ? "cwd" : "path";
}

/** Same for `kind`: narrow to the union `actionFind` accepts. */
function entryKind(value: unknown): "file" | "dir" {
	return value === "dir" ? "dir" : "file";
}

/** Same for `action`: narrow to a string for set membership without an `as` cast at the call site. */
function actionName(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export default function repoExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "repo",
		label: "Repo",
		description:
			"Inspect repositories without launching a shell (grep requires ripgrep): detected stack and manifests, layout and file counts, CMake targets with links in both directions, CMake presets, directory trees, glob search, regex search with per-file counts, declaration outlines, batch symbol sweeps, multi-file reads with line ranges or match windows, Git working-tree changes, revision comparison file lists, and scoped patches, disk usage, JSON/INI/TOML key parity, and a markdown title index.",
		promptSnippet:
			"Inspect repo: overview/stack, CMake modules & presets, tree, find, grep, outline, usage, read, changes, diff, size, data, docs, env",
		promptGuidelines: [
			"Use repo with action=overview first in an unfamiliar repository; it reports manifests, layout, file counts and git state in one call.",
			"Use repo with action=modules to get targets, link dependencies and include directories before editing build files; fall back to overview or tree for non-CMake repos.",
			"Use repo with action=tree, find or grep instead of ad-hoc shell listings and searches; paths come back repo-relative and respect .gitignore.",
			"Pass paths: [...] instead of path to query several roots in one call: grep, outline, usage and data accept it.",
			"Use repo action=outline for a file outline (every declaration with its line number) instead of grepping for declarations or re-reading a long file to find regions; depth 1 keeps top-level declarations, depth 2 adds members. On a directory it returns symbols and line counts per file.",
			"Use repo action=usage with names: [...] to answer 'where is each of these used' for many symbols at once; it returns per-name counts, files and a best location in one call instead of a loop of greps.",
			"Use repo action=data for JSON/INI/TOML key inventory and cross-file key parity instead of parsing files in a shell; pass keys: [...] to check specific keys across files.",
			"Use repo with action=grep count: true for per-file match counts, and filesWithMatches: true to list only the files that contain a match.",
			"Pass includeIgnored: true (and exclude: [...]) to reach build output or other gitignored paths instead of dropping to fd -u.",
			"Use repo with action=read to read several files, a line range, or windows around a pattern in one call.",
			"Use repo action=changes for local status. For what changed on a branch, use repo action=diff with stat: true, from: the base branch, to: HEAD, and mergeBase: true; no paths needed. For patches, use action=diff with explicit paths. Omit from/to for unstaged; use HEAD to :index for staged or HEAD to :worktree for all tracked changes.",
			"Use repo with action=size for disk usage, action=size lines: true for per-file line counts, action=docs for a markdown index, and action=env to check tool availability.",
		],
		parameters: repoParameters,
		async execute(_toolCallId, params: RepoParams, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const run = createRunner(pi, signal);
			const cwd = ctx.cwd;
			const target = normalizePath(cwd, params.path);

			if (params.action !== "changes" && params.action !== "diff" && params.action !== "read" && !existsSync(target)) {
				return {
					content: [{ type: "text", text: `Path not found: ${params.path ?? target}` }],
					details: { action: params.action, error: "missing-path" },
				};
			}

			const includeIgnored = params.includeIgnored ?? false;
			const exclude = toStringList(params.exclude);

			// `paths` widens a single query to several roots; every other action stays single-root.
			const multiRootAction = params.action === "grep" || params.action === "outline" || params.action === "usage" || params.action === "data";
			const explicitRoots = multiRootAction ? resolveRoots(cwd, params.paths, target) : [target];
			const multiRoot = explicitRoots.length > 1;
			if (multiRoot) {
				const absent = explicitRoots.find((entry) => !existsSync(entry));
				if (absent) {
					return {
						content: [{ type: "text", text: `Path not found: ${relPosix(cwd, absent)}` }],
						details: { action: params.action, error: "missing-path" },
					};
				}
			}

			const base = computeBase(cwd, multiRoot ? cwd : target, relativeToMode(params.relativeTo));
			const walkRoot = multiRoot ? cwd : target;
			const walkOptions: WalkOptions = WALK_ACTIONS.has(actionName(params.action))
				? await buildWalkOptions(run, walkRoot, includeIgnored, exclude)
				: { maxDepth: 8, includeDirs: true, includeIgnored, exclude };

			let text: string;
			let error: string | undefined;

			switch (params.action) {
				case "overview":
					text = await actionOverview(run, cwd, target, base, walkOptions);
					break;
				case "modules":
					text = await actionModules(run, cwd, target, base, params.limit ?? 200, walkOptions);
					break;
				case "presets":
					text = actionPresets(cwd, target, base);
					break;
				case "tree":
					text = actionTree(cwd, target, params.depth ?? 2, params.includeDirs ?? true, params.limit ?? 200, walkOptions);
					break;
				case "find":
					text = await actionFind(
						run,
						cwd,
						target,
						base,
						params.pattern ?? "*",
						entryKind(params.kind),
						params.limit ?? 60,
						walkOptions,
					);
					break;
				case "grep":
					if (!params.pattern) {
						text = "grep needs a pattern.";
						error = "missing-pattern";
						break;
					}
					text = await actionGrep(run, cwd, explicitRoots, base, params.pattern, {
						glob: toStringList(params.glob),
						context: params.context ?? 0,
						ignoreCase: params.ignoreCase ?? false,
						limit: params.limit ?? 60,
						words: params.words ?? false,
						fileType: params.fileType,
						count: params.count ?? false,
						filesWithMatches: params.filesWithMatches ?? false,
						includeIgnored,
						exclude,
					});
					break;
				case "outline":
					text = actionOutline(cwd, explicitRoots, base, params.pattern, params.depth ?? 2, params.limit ?? 200, walkOptions);
					break;
				case "usage":
					text = await actionUsage(run, cwd, explicitRoots, base, toStringList(params.names), {
						ignoreCase: params.ignoreCase ?? false,
						glob: toStringList(params.glob),
						fileType: params.fileType,
						includeIgnored,
						exclude,
						limit: params.limit ?? 60,
						topFiles: 3,
					});
					break;
				case "read": {
					const multi = params.paths?.length ? params.paths : undefined;
					const files = multi ?? (params.path ? [params.path] : []);
					const note = multi && params.path ? "`path` is ignored when `paths` is set; files are resolved from the session cwd.\n\n" : "";
					text = note + actionRead(cwd, files, {
						start: params.start ?? 1,
						limit: params.limit ?? 80,
						around: params.around,
						before: params.before ?? 5,
						after: params.after ?? 5,
						ignoreCase: params.ignoreCase ?? false,
					});
					break;
				}
				case "changes":
					text = await actionChanges(run, cwd, target, base, params.limit ?? 60);
					break;
				case "diff":
					if (params.path !== undefined && params.paths !== undefined) throw new Error("repo diff accepts path or paths, not both.");
					text = await actionDiff(run, cwd, params.paths ?? (params.path === undefined ? [] : [params.path]), params);
					break;
				case "size":
					text = actionSize(cwd, target, base, params.limit ?? 15, walkOptions, params.lines ?? false);
					break;
				case "data":
					text = actionData(cwd, explicitRoots, base, params.pattern, toStringList(params.keys), params.limit ?? 80, walkOptions);
					break;
				case "docs":
					text = actionDocs(cwd, target, base, params.pattern, params.limit ?? 200, walkOptions);
					break;
				case "env":
					text = await actionEnv(run, cwd, target);
					break;
				default:
					text = `Unknown action: ${String(params.action)}`;
					error = "unknown-action";
			}

			return {
				content: [{ type: "text", text: truncate(text) }],
				details: { action: params.action, path: relPosix(cwd, target), ...(error ? { error } : {}) },
			};
		},
	});
}
