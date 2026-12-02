import { resolve } from "node:path";

import { DEFAULT_DIFF_STAT_LIMIT } from "../constants.ts";
import { parseNameStatus } from "../describe/git.ts";
import { isInsidePath, normalizePath, relPosix } from "../substrate/paths.ts";

import type { RunBinary } from "../substrate/paths.ts";


// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

export const DIFF_INDEX = ":index";
export const DIFF_WORKTREE = ":worktree";

export type DiffOptions = { from?: string; to?: string; staged?: boolean; stat?: boolean; mergeBase?: boolean; limit?: number };
export type DiffEndpoints = [from: string, to: string];

export function diffEndpoints(options: DiffOptions): DiffEndpoints {
	const { from, to, staged } = options;
	if (from === undefined && to === undefined) {
		return staged ? ["HEAD", DIFF_INDEX] : [DIFF_INDEX, DIFF_WORKTREE];
	}
	if (staged !== undefined) throw new Error("repo diff accepts from/to or staged, not both.");
	if (!from?.trim() || !to?.trim()) throw new Error("repo diff requires both from and to when specifying endpoints.");
	return [from, to];
}

export async function resolveDiffCommit(run: RunBinary, root: string, revision: string): Promise<string> {
	const result = await run("git", ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`], root);
	if (!result.ok) throw new Error(`Cannot resolve Git revision ${JSON.stringify(revision)}: ${result.text}`);
	return result.text.trim();
}

export async function diffGitArgs(run: RunBinary, root: string, [from, to]: DiffEndpoints, mergeBase = false): Promise<string[] | undefined> {
	if (mergeBase) {
		if ([from, to].some((endpoint) => endpoint === DIFF_INDEX || endpoint === DIFF_WORKTREE)) {
			throw new Error("repo diff with mergeBase requires from and to to be Git revisions.");
		}
		return ["--merge-base", await resolveDiffCommit(run, root, from), await resolveDiffCommit(run, root, to)];
	}
	const rank = (endpoint: string) => endpoint === DIFF_WORKTREE ? 2 : endpoint === DIFF_INDEX ? 1 : 0;
	const reverse = rank(from) > rank(to);
	const [left, right] = reverse ? [to, from] : [from, to];
	const args = reverse ? ["-R"] : [];
	if (left === DIFF_INDEX || left === DIFF_WORKTREE) {
		return left === right ? undefined : args;
	}
	if (right === DIFF_INDEX) {
		// Implicit HEAD lets Git compare the index against the empty tree on an unborn branch.
		args.push("--cached");
		if (left !== "HEAD") args.push(await resolveDiffCommit(run, root, left));
	} else {
		args.push(await resolveDiffCommit(run, root, left));
		if (right !== DIFF_WORKTREE) args.push(await resolveDiffCommit(run, root, right));
	}
	return args;
}

function renderDiffStat(text: string, cwd: string, root: string, limit: number): string {
	const changes = parseNameStatus(text);
	if (changes.length === 0) return "No changed files.";
	const display = (gitPath: string): string => {
		const path = relPosix(cwd, resolve(root, gitPath));
		return path.trim() !== path || /["\t\r\n]| -> /.test(path) ? JSON.stringify(path) : path;
	};
	const shown = changes.slice(0, Math.max(0, limit));
	const lines = [`Changed files (${changes.length}):`];
	for (const { code, path, original } of shown) {
		lines.push(`  ${code}  ${original ? `${display(original)} -> ` : ""}${display(path)}`);
	}
	if (shown.length < changes.length) lines.push(`  ... ${changes.length - shown.length} more`);
	return lines.join("\n");
}

export async function actionDiff(run: RunBinary, cwd: string, paths: string[], options: DiffOptions): Promise<string> {
	const { stat = false, mergeBase = false, limit = DEFAULT_DIFF_STAT_LIMIT } = options;
	const endpoints = diffEndpoints(options);
	if (paths.some((path) => !path.trim())) throw new Error("repo diff paths must not be empty.");
	if (!stat && !paths.length) throw new Error("repo diff needs explicit paths for patches; use stat: true for a changed-file list.");
	const toplevel = await run("git", ["rev-parse", "--show-toplevel"], cwd);
	if (!toplevel.ok) throw new Error(`Cannot locate worktree: ${toplevel.text}`);
	const root = toplevel.text.replace(/\r?\n$/, "");
	const pathspecs = paths.map((path) => {
		const abs = resolve(normalizePath(cwd, path));
		const rel = relPosix(root, abs);
		if (!isInsidePath(root, abs) || (!stat && rel === ".")) {
			throw new Error(`repo diff requires paths inside the worktree${stat ? "" : ", not its root or an outside path"}: ${path}`);
		}
		return rel;
	});
	const [from, to] = endpoints;
	const local = endpoints.includes(DIFF_WORKTREE);
	const note = mergeBase ? " (from merge base)" : local ? " (untracked files excluded)" : "";
	const heading = `Git diff${stat ? " stat" : ""}: ${JSON.stringify(from)} -> ${JSON.stringify(to)}${note}`;
	const noDiff = `${heading}\n${stat ? "No changed files." : "No diff for the requested paths."}`;
	const comparison = await diffGitArgs(run, root, endpoints, mergeBase);
	if (!comparison) return noDiff;
	const format = stat ? ["--name-status", "-z", "--find-renames"] : ["--patch"];
	const args = ["--no-optional-locks", "--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "diff",
		...format, "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=dirty"];
	const result = await run("git", [...args, ...comparison, "--", ...pathspecs], root);
	if (!result.ok) throw new Error(`Git diff failed: ${result.text}`);
	if (!result.text) return noDiff;
	return `${heading}\n\n${stat ? renderDiffStat(result.text, cwd, root, limit) : result.text}`;
}
