import { dirname, join, resolve } from "node:path";

import { countLinesIfText, gitState, parseNumstat, parseStatusPorcelain } from "../describe/git.ts";
import { isDirectoryPath, isInsidePath, relPosix } from "../substrate/paths.ts";
import type { GitChange, GitNumstat } from "../describe/git.ts";
import type { BinaryResult, RunBinary } from "../substrate/paths.ts";

// ---------------------------------------------------------------------------
// changes
// ---------------------------------------------------------------------------

export function renderChangeGroup(
	title: string,
	changes: GitChange[],
	stats: Map<string, GitNumstat> | undefined,
	limit: number,
	display: (gitPath: string) => string,
	annotate: (change: GitChange) => string,
): string[] {
	if (changes.length === 0) return [];
	const lines: string[] = [`${title} (${changes.length}):`];
	for (const change of changes.slice(0, limit)) {
		const path = change.original ? `${display(change.original)} -> ${display(change.path)}` : display(change.path);
		const delta = stats?.get(change.path);
		const suffix = delta ? (delta.added === "-" ? "  binary" : `  +${delta.added} -${delta.deleted}`) : "";
		lines.push(`  ${change.code}  ${path}${suffix}${annotate(change)}`);
	}
	if (changes.length > limit) lines.push(`  ... ${changes.length - limit} more`);
	return lines;
}

export function containingDirectory(path: string): string {
	let directory = path;
	while (!isDirectoryPath(directory)) {
		const parent = dirname(directory);
		if (parent === directory) return directory;
		directory = parent;
	}
	return directory;
}

export async function actionChanges(run: RunBinary, cwd: string, root: string, base: string, limit: number): Promise<string> {
	const toplevel = await run("git", ["rev-parse", "--show-toplevel"], containingDirectory(root));
	if (!toplevel.ok) return `Cannot locate worktree for ${relPosix(cwd, root)}: ${toplevel.text}`;
	const repoRoot = toplevel.text.replace(/\r?\n$/, "");
	const status = await run("git", [
		"--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all",
	], repoRoot);
	if (!status.ok) return `Cannot read Git status for ${relPosix(cwd, root)}: ${status.text}`;

	const changes = parseStatusPorcelain(status.text);
	const header = await gitState(run, repoRoot, changes.length);
	if (changes.length === 0) return [...header, "working tree clean (nothing staged, unstaged or untracked)"].join("\n");

	const resolveChangePath = (gitPath: string): string => resolve(repoRoot, gitPath);
	const display = (gitPath: string): string => relPosix(base, resolveChangePath(gitPath));
	const inScope = (gitPath: string): boolean => isInsidePath(root, resolveChangePath(gitPath));
	const scoped = changes.filter(({ path, original }) => inScope(path) || (original !== undefined && inScope(original)));
	const dropped = changes.length - scoped.length;
	if (scoped.length === 0) {
		return [...header, `no changes under ${relPosix(cwd, root)} (${dropped} elsewhere in the worktree)`].join("\n");
	}

	const conflicts = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
	const staged: GitChange[] = [];
	const unstaged: GitChange[] = [];
	const untracked: GitChange[] = [];
	const conflicted: GitChange[] = [];
	for (const change of scoped) {
		if (conflicts.has(change.code)) {
			conflicted.push(change);
			continue;
		}
		if (change.code === "??") {
			untracked.push(change);
			continue;
		}
		if (change.code[0] !== " ") staged.push(change);
		if (change.code[1] !== " ") unstaged.push(change);
	}

	const diffArgs = ["--no-optional-locks", "diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z"];
	const [stagedDiff, unstagedDiff] = await Promise.all([
		staged.length ? run("git", [...diffArgs, "--cached"], repoRoot) : undefined,
		unstaged.length ? run("git", diffArgs, repoRoot) : undefined,
	]);
	const lines: string[] = [...header, ""];
	const addGroup = (title: string, entries: GitChange[], diff?: BinaryResult) => {
		const stats = diff?.ok ? parseNumstat(diff.text) : undefined;
		lines.push(...renderChangeGroup(title, entries, stats, limit, display, () => ""));
		if (diff && !diff.ok) lines.push(`  ${title} line counts unavailable: ${diff.text}`);
	};
	addGroup("staged", staged, stagedDiff);
	if (staged.length === 0) lines.push("staged: none");
	addGroup("unstaged", unstaged, unstagedDiff);
	lines.push(
		...renderChangeGroup("untracked", untracked, undefined, limit, display, (change) => {
			const count = countLinesIfText(resolveChangePath(change.path));
			return count === undefined ? "" : `  new, ${count} lines`;
		}),
	);
	lines.push(...renderChangeGroup("conflicted", conflicted, undefined, limit, display, () => ""));
	if (dropped > 0) lines.push("", `(${dropped} change(s) outside ${relPosix(cwd, root)} omitted)`);
	return lines.join("\n").trimEnd();
}

