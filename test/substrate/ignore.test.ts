import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import { buildIgnoreIndex } from "../../src/substrate/ignore.ts";
import { pathKey } from "../../src/substrate/paths.ts";
import type { RunBinary } from "../../src/substrate/paths.ts";

interface RecordedCall {
	command: string;
	args: string[];
	cwd: string;
	allowNoMatches?: boolean;
}

function fakeRunner(text: string, ok = true): { run: RunBinary; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	const run: RunBinary = async (command, args, cwd, allowNoMatches) => {
		calls.push({ command, args, cwd, allowNoMatches });
		return { ok, text };
	};
	return { run, calls };
}

const tempRoots: string[] = [];

function makeTempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "pi-repo-ignore-"));
	tempRoots.push(root);
	return root;
}

afterAll(() => {
	for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

describe("buildIgnoreIndex", () => {
	test("returns undefined when the root does not exist", async () => {
		const { run, calls } = fakeRunner("");
		expect(await buildIgnoreIndex(run, join(makeTempRoot(), "missing"))).toBeUndefined();
		expect(calls).toHaveLength(0);
	});

	test("returns undefined when the root is a regular file", async () => {
		const root = makeTempRoot();
		const file = join(root, "file.txt");
		writeFileSync(file, "x", "utf8");
		const { run, calls } = fakeRunner("");
		expect(await buildIgnoreIndex(run, file)).toBeUndefined();
		expect(calls).toHaveLength(0);
	});

	test("asks git for tracked plus untracked-but-not-ignored files", async () => {
		const root = makeTempRoot();
		const { run, calls } = fakeRunner("");
		await buildIgnoreIndex(run, root);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.command).toBe("git");
		expect(calls[0]?.args).toEqual([
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
		]);
		expect(calls[0]?.cwd).toBe(root);
	});

	test("returns undefined when git fails", async () => {
		const root = makeTempRoot();
		const { run } = fakeRunner("fatal: not a git repository", false);
		expect(await buildIgnoreIndex(run, root)).toBeUndefined();
	});

	test("returns empty sets for empty output", async () => {
		const root = makeTempRoot();
		const { run } = fakeRunner("");
		const index = await buildIgnoreIndex(run, root);
		expect(index).toBeDefined();
		expect(index?.files.size).toBe(0);
		expect(index?.dirs.size).toBe(0);
	});

	test("skips empty NUL-separated entries", async () => {
		const root = makeTempRoot();
		const { run } = fakeRunner("a.ts\u0000\u0000b.ts\u0000");
		const index = await buildIgnoreIndex(run, root);
		expect(index?.files.size).toBe(2);
		expect(index?.files.has(pathKey(resolve(root, "a.ts")))).toBe(true);
		expect(index?.files.has(pathKey(resolve(root, "b.ts")))).toBe(true);
	});

	test("resolves every printed path against the root", async () => {
		const root = makeTempRoot();
		const { run } = fakeRunner("README.md\u0000src/index.ts\u0000docs/guide.md\u0000");
		const index = await buildIgnoreIndex(run, root);

		expect(index?.files.size).toBe(3);
		expect(index?.files.has(pathKey(resolve(root, "README.md")))).toBe(true);
		expect(index?.files.has(pathKey(resolve(root, "src/index.ts")))).toBe(true);
		expect(index?.files.has(pathKey(resolve(root, "docs/guide.md")))).toBe(true);
	});

	test("keys match what the walk looks up with pathKey(join(root, ...))", async () => {
		const root = makeTempRoot();
		const { run } = fakeRunner("src/substrate/paths.ts\u0000");
		const index = await buildIgnoreIndex(run, root);

		expect(index?.files.has(pathKey(join(root, "src", "substrate", "paths.ts")))).toBe(true);
		expect(index?.dirs.has(pathKey(join(root, "src", "substrate")))).toBe(true);
	});

	test("registers every intermediate directory, but never the root or a file leaf", async () => {
		const root = makeTempRoot();
		const { run } = fakeRunner("src/substrate/deep/x.ts\u0000");
		const index = await buildIgnoreIndex(run, root);

		expect(index?.dirs.size).toBe(3);
		expect(index?.dirs.has(pathKey(join(root, "src")))).toBe(true);
		expect(index?.dirs.has(pathKey(join(root, "src", "substrate")))).toBe(true);
		expect(index?.dirs.has(pathKey(join(root, "src", "substrate", "deep")))).toBe(true);
		expect(index?.dirs.has(pathKey(root))).toBe(false);
		expect(index?.dirs.has(pathKey(join(root, "src", "substrate", "deep", "x.ts")))).toBe(false);
		expect(index?.files.has(pathKey(join(root, "src", "substrate", "deep", "x.ts")))).toBe(true);
	});

	test("adds no directories for files at the root", async () => {
		const root = makeTempRoot();
		const { run } = fakeRunner("package.json\u0000readme.md\u0000");
		const index = await buildIgnoreIndex(run, root);

		expect(index?.files.size).toBe(2);
		expect(index?.dirs.size).toBe(0);
	});

	test("deduplicates directories shared by several files", async () => {
		const root = makeTempRoot();
		const { run } = fakeRunner("src/a.ts\u0000src/b.ts\u0000src/sub/c.ts\u0000");
		const index = await buildIgnoreIndex(run, root);

		expect(index?.files.size).toBe(3);
		expect(index?.dirs.size).toBe(2);
		expect(index?.dirs.has(pathKey(join(root, "src")))).toBe(true);
		expect(index?.dirs.has(pathKey(join(root, "src", "sub")))).toBe(true);
	});

	test("propagates a runner failure instead of swallowing it", async () => {
		const root = makeTempRoot();
		const run: RunBinary = async () => {
			throw new Error("spawn git ENOENT");
		};
		await expect(buildIgnoreIndex(run, root)).rejects.toThrow("spawn git ENOENT");
	});
});