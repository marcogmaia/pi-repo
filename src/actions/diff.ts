import { Type } from "typebox";
import { resolve } from "node:path";

import { isInsidePath, normalizePath, relPosix } from "../substrate/paths.ts";
import type { RunBinary } from "../substrate/paths.ts";

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

export const DIFF_INDEX = ":index";
export const DIFF_WORKTREE = ":worktree";

export type DiffOptions = { from?: string; to?: string; staged?: boolean };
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

export async function diffGitArgs(run: RunBinary, root: string, [from, to]: DiffEndpoints): Promise<string[] | undefined> {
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

export async function actionDiff(run: RunBinary, cwd: string, paths: string[], options: DiffOptions): Promise<string> {
	const endpoints = diffEndpoints(options);
	if (!paths.length || paths.some((path) => !path.trim())) throw new Error("repo diff needs explicit paths.");
	const toplevel = await run("git", ["rev-parse", "--show-toplevel"], cwd);
	if (!toplevel.ok) throw new Error(`Cannot locate worktree: ${toplevel.text}`);
	const root = toplevel.text.replace(/\r?\n$/, "");
	const pathspecs = paths.map((path) => {
		const abs = resolve(normalizePath(cwd, path));
		const rel = relPosix(root, abs);
		if (!isInsidePath(root, abs) || rel === ".") {
			throw new Error(`repo diff requires paths inside the worktree, not its root or an outside path: ${path}`);
		}
		return rel;
	});
	const [from, to] = endpoints;
	const local = endpoints.includes(DIFF_WORKTREE);
	const heading = `Git diff: ${JSON.stringify(from)} -> ${JSON.stringify(to)}${local ? " (untracked files excluded)" : ""}`;
	const noDiff = `${heading}\nNo diff for the requested paths.`;
	const comparison = await diffGitArgs(run, root, endpoints);
	if (!comparison) return noDiff;
	const args = ["--no-optional-locks", "--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "diff",
		"--patch", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=dirty"];
	const result = await run("git", [...args, ...comparison, "--", ...pathspecs], root);
	if (!result.ok) throw new Error(`Git diff failed: ${result.text}`);
	return result.text ? `${heading}\n\n${result.text}` : noDiff;
}

