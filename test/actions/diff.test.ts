import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

import { actionDiff } from "../../src/actions/diff.ts";
import type { RunBinary } from "../../src/substrate/paths.ts";

const root = resolve("example-worktree");

function fakeGit(output = "") {
	const calls: string[][] = [];
	const run: RunBinary = async (command, args) => {
		expect(command).toBe("git");
		calls.push(args);
		if (args[0] === "rev-parse") {
			if (args[1] === "--show-toplevel") return { ok: true, text: `${root}\n` };
			return { ok: true, text: args.at(-1) === "HEAD^{commit}" ? "222\n" : "111\n" };
		}
		return { ok: true, text: output };
	};
	return { run, calls };
}

function records(...fields: string[]): string {
	return fields.join("\0") + "\0";
}

describe("repo diff stat", () => {
	test("lists changes across the whole worktree without paths, including renames and deletes", async () => {
		const { run, calls } = fakeGit(records("R100", "old name.ts", "new name.ts", "M", "src/in.ts", "D", "gone.ts"));
		const text = await actionDiff(run, join(root, "src"), [], { stat: true, from: "main", to: "HEAD" });
		expect(text).toBe([
			'Git diff stat: "main" -> "HEAD"',
			"",
			"Changed files (3):",
			"  R100  ../old name.ts -> ../new name.ts",
			"  M  in.ts",
			"  D  ../gone.ts",
		].join("\n"));
		const args = calls.at(-1)!;
		expect(args).toContain("--name-status");
		expect(args).toContain("-z");
		expect(args).toContain("--find-renames");
		expect(args).not.toContain("--patch");
		expect(args.slice(-3)).toEqual(["111", "222", "--"]);
	});

	test("supports a merge-base comparison and scoped literal paths", async () => {
		const { run, calls } = fakeGit(records("A", "src/[name].ts"));
		const text = await actionDiff(run, join(root, "src"), ["[name].ts"], {
			stat: true, mergeBase: true, from: "origin/main", to: "HEAD",
		});
		expect(text).toContain('(from merge base)\n\nChanged files (1):\n  A  [name].ts');
		const args = calls.at(-1)!;
		expect(args).toContain("--literal-pathspecs");
		expect(args.slice(-5)).toEqual(["--merge-base", "111", "222", "--", "src/[name].ts"]);
	});

	test("caps the list by file, reports omissions, and quotes tabs and newlines", async () => {
		const { run } = fakeGit(records("R075", "old\tname", "new\nname", "D", "gone.ts"));
		const text = await actionDiff(run, root, [], { stat: true, limit: 1 });
		expect(text).toBe([
			'Git diff stat: ":index" -> ":worktree" (untracked files excluded)',
			"",
			"Changed files (2):",
			'  R075  "old\\tname" -> "new\\nname"',
			"  ... 1 more",
		].join("\n"));
	});

	test("defaults to 60 results", async () => {
		const { run } = fakeGit(records(...Array.from({ length: 61 }, (_, i) => ["A", `file-${i}.ts`]).flat()));
		const text = await actionDiff(run, root, [], { stat: true, staged: true });
		expect(text).toContain("Changed files (61):");
		expect(text).toMatch(/  A  file-59\.ts\n  \.\.\. 1 more$/);
	});

	test("handles an empty diff and identical local endpoints", async () => {
		const { run, calls } = fakeGit();
		expect(await actionDiff(run, root, [], { stat: true })).toMatch(/No changed files\.$/);
		expect(await actionDiff(run, root, [], { stat: true, from: ":index", to: ":index" })).toMatch(/No changed files\.$/);
		expect(calls).toHaveLength(3);
	});

	test("rejects a merge-base comparison with a local endpoint", async () => {
		const { run } = fakeGit();
		await expect(actionDiff(run, root, [], { stat: true, mergeBase: true, from: "HEAD", to: ":index" }))
			.rejects.toThrow("mergeBase requires from and to to be Git revisions");
	});

	test("rejects blank and outside paths rather than widening the comparison", async () => {
		const { run } = fakeGit();
		await expect(actionDiff(run, root, [" "], { stat: true })).rejects.toThrow("paths must not be empty");
		await expect(actionDiff(run, root, ["../outside"], { stat: true })).rejects.toThrow("paths inside the worktree");
	});
});

describe("repo diff patch", () => {
	test("still requires explicit paths and rejects the worktree root", async () => {
		const { run } = fakeGit();
		await expect(actionDiff(run, root, [], {})).rejects.toThrow("needs explicit paths for patches");
		await expect(actionDiff(run, root, ["."], {})).rejects.toThrow("not its root");
	});

	test("retains scoped patch output and reversed endpoints", async () => {
		const patch = "diff --git b/src/demo.ts a/src/demo.ts\n";
		const { run, calls } = fakeGit(patch);
		const text = await actionDiff(run, root, ["src/demo.ts"], { from: ":worktree", to: ":index" });
		expect(text).toBe(`Git diff: ":worktree" -> ":index" (untracked files excluded)\n\n${patch}`);
		const args = calls.at(-1)!;
		expect(args).toContain("--patch");
		expect(args).not.toContain("--name-status");
		expect(args.slice(-3)).toEqual(["-R", "--", "src/demo.ts"]);
	});
});
