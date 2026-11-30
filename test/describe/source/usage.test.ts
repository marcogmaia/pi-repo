import { beforeEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";

import { actionUsage, collectUsageStats, looksLikeDeclaration, renderUsageTable, renderUsageTopFiles, usagePattern } from "../../../src/describe/source/usage.ts";
import { versionCache } from "../../../src/substrate/paths.ts";

import type { UsageOptions } from "../../../src/describe/source/usage.ts";
import type { BinaryResult, RunBinary } from "../../../src/substrate/paths.ts";

// Real cwd so rebaseOutput turns rg's cwd-relative paths back into "src/..." on any host.
const cwd = process.cwd();

/** One rg --json match record. */
function record(path: string, line: number, text: string, submatches: string[]): string {
	return JSON.stringify({
		type: "match",
		data: {
			path: { text: path },
			lines: { text: `${text}\n` },
			line_number: line,
			submatches: submatches.map((match) => ({ match: { text: match } })),
		},
	});
}

const squash = (line: string) => line.replace(/\s+/g, " ").trim();

const sweep = [
	record("src/a.ts", 3, "function bar() {", ["bar"]),
	record("src/a.ts", 9, "const foobar = 1;", ["foobar"]),
	record("src/b.ts", 2, "  bar(); foobar();", ["bar", "foobar"]),
	record("src/b.ts", 7, "class bar {", ["bar"]),
	record("src/c.ts", 1, "using FOO = int;", ["FOO"]),
	JSON.stringify({ type: "begin", data: { path: { text: "src/c.ts" } } }),
	JSON.stringify({ type: "summary", data: {} }),
].join("\n");

describe("usagePattern", () => {
	test("a word-like name is wrapped in boundaries so a substring cannot match", () => {
		expect(usagePattern(["bar"], false)).toBe("(?:\\bbar\\b)");
	});

	test("a name without word edges keeps only escaping", () => {
		expect(usagePattern(["operator<<"], false)).toBe("(?:operator<<)");
	});

	test("longest name first so a prefix cannot win the alternation", () => {
		expect(usagePattern(["GetWorld", "GetWorldCache"], false)).toBe("(?:\\bGetWorldCache\\b|\\bGetWorld\\b)");
	});

	test("regex metacharacters in a name are escaped", () => {
		expect(usagePattern(["a.b"], false)).toBe("(?:\\ba\\.b\\b)");
	});

	test("ignoreCase prefixes the whole alternation", () => {
		expect(usagePattern(["Foo"], true)).toBe("(?i)(?:\\bFoo\\b)");
	});
});

describe("looksLikeDeclaration", () => {
	test("a type declaration names the symbol", () => {
		expect(looksLikeDeclaration("class Foo {", "Foo")).toBe(true);
		expect(looksLikeDeclaration("export interface Foo", "Foo")).toBe(true);
	});

	test("a function definition or a bound value counts", () => {
		expect(looksLikeDeclaration("function foo() {", "foo")).toBe(true);
		expect(looksLikeDeclaration("const foo = 1;", "foo")).toBe(true);
	});

	test("a prototype, a call and a return are not declarations", () => {
		expect(looksLikeDeclaration("int Foo::bar();", "bar")).toBe(false);
		expect(looksLikeDeclaration("foo(bar);", "foo")).toBe(false);
		expect(looksLikeDeclaration("    return foo;", "foo")).toBe(false);
		expect(looksLikeDeclaration("if (Foo) {", "Foo")).toBe(false);
	});

	test("regex metacharacters in the name are escaped", () => {
		expect(looksLikeDeclaration("std::ostream& operator<<(", "operator<<")).toBe(true);
	});

	test("CURRENT BEHAVIOR: an out-of-line method definition is not recognised", () => {
		// The return-type rule cannot see past "Foo::", so "declared" stays unset and the
		// table falls back to "~ = first match, not a verified definition".
		expect(looksLikeDeclaration("int Foo::bar() {", "bar")).toBe(false);
	});
});

describe("collectUsageStats", () => {
	test("a substring match is not attributed to the shorter name", () => {
		// "foobar" is reported by rg for /\bbar\b/ only when rg is wrong about boundaries;
		// even then the exact-name lookup drops it instead of counting it as "bar".
		const stats = collectUsageStats(sweep, cwd, cwd, ["bar"], false);
		const hit = stats.get("bar")!;
		expect(hit.count).toBe(3);
		expect([...hit.files.entries()]).toEqual([["src/a.ts", 1], ["src/b.ts", 2]]);
	});

	test("both names are counted from the same record", () => {
		const stats = collectUsageStats(sweep, cwd, cwd, ["bar", "foobar"], false);
		expect(stats.get("foobar")!.count).toBe(2);
		expect([...stats.get("foobar")!.files.entries()]).toEqual([["src/a.ts", 1], ["src/b.ts", 1]]);
	});

	test("a case-sensitive sweep does not fold FOO into Foo", () => {
		expect(collectUsageStats(sweep, cwd, cwd, ["Foo"], false).get("Foo")!.count).toBe(0);
		expect(collectUsageStats(sweep, cwd, cwd, ["Foo"], true).get("Foo")!.count).toBe(1);
	});

	test("the first match and a likely declaration are recorded separately", () => {
		const hit = collectUsageStats(sweep, cwd, cwd, ["bar"], false).get("bar")!;
		expect(hit.first).toEqual({ path: "src/a.ts", line: 3 });
		expect(hit.declared).toEqual({ path: "src/a.ts", line: 3 });
	});

	test("a name seen only at a call site has a first match but no declaration", () => {
		const hit = collectUsageStats(record("src/a.ts", 5, "  launch();", ["launch"]), cwd, cwd, ["launch"], false).get("launch")!;
		expect(hit.first).toEqual({ path: "src/a.ts", line: 5 });
		expect(hit.declared).toBeUndefined();
	});

	test("base64 byte payloads are decoded like text payloads", () => {
		const encoded = JSON.stringify({
			type: "match",
			data: {
				path: { bytes: Buffer.from("src/a.ts").toString("base64") },
				lines: { bytes: Buffer.from("bar();\n").toString("base64") },
				line_number: 4,
				submatches: [{ match: { text: "bar" } }],
			},
		});
		expect(collectUsageStats(encoded, cwd, cwd, ["bar"], false).get("bar")!.count).toBe(1);
	});

	test("a name that never appears stays at zero", () => {
		expect(collectUsageStats(sweep, cwd, cwd, ["absent"], false).get("absent")).toEqual({ count: 0, files: new Map() });
	});
});

describe("renderUsageTable", () => {
	const stats = collectUsageStats(sweep, cwd, cwd, ["bar", "absent"], false);

	test("one row per name with count, distinct files and location", () => {
		const rows = renderUsageTable(["bar", "absent"], stats);
		expect(rows[0]).toBe("name    count  files  at");
		expect(squash(rows[1]!)).toBe("bar 3 2 src/a.ts:3");
		expect(squash(rows[2]!)).toBe("absent 0 0 -");
	});

	test("a first match that is not a declaration is marked with a tilde", () => {
		const hits = collectUsageStats(record("src/a.ts", 5, "  launch();", ["launch"]), cwd, cwd, ["launch"], false);
		expect(squash(renderUsageTable(["launch"], hits)[1]!)).toBe("launch 1 1 ~src/a.ts:5");
	});
});

describe("renderUsageTopFiles", () => {
	test("ranks files by count and respects topFiles", () => {
		const output = [record("src/a.ts", 3, "bar(); bar();", ["bar", "bar"]), record("src/b.ts", 2, "bar();", ["bar"])].join("\n");
		const stats = collectUsageStats(output, cwd, cwd, ["bar"], false);
		expect(renderUsageTopFiles(["bar"], stats, 1, 10)).toEqual(["", "top files:", "  bar: 2x src/a.ts"]);
	});

	test("names with no hits are skipped", () => {
		const stats = collectUsageStats(record("src/a.ts", 1, "foo();", ["foo"]), cwd, cwd, ["foo", "absent"], false);
		expect(renderUsageTopFiles(["foo", "absent"], stats, 5, 10).some((line) => line.includes("absent"))).toBe(false);
	});

	test("the limit caps how many names are listed", () => {
		const stats = collectUsageStats(record("src/a.ts", 1, "foo(); bar();", ["foo", "bar"]), cwd, cwd, ["foo", "bar"], false);
		const lines = renderUsageTopFiles(["foo", "bar"], stats, 5, 1);
		expect(lines).toContain("  foo: 1x src/a.ts");
		expect(lines).toContain("... limit 1 name(s) reached (raise limit).");
		expect(lines.some((line) => line.startsWith("  bar:"))).toBe(false);
	});

	test("the per-name table and the per-file breakdown are different views of one sweep", () => {
		const stats = collectUsageStats(sweep, cwd, cwd, ["bar"], false);
		const byName = renderUsageTable(["bar"], stats);
		const byFile = renderUsageTopFiles(["bar"], stats, 5, 10);
		expect(squash(byName[1]!)).toBe("bar 3 2 src/a.ts:3"); // 3 matches in 2 files
		expect(byFile).toContain("  bar: 2x src/b.ts, 1x src/a.ts"); // same 3 matches, split per file
	});
});

describe("actionUsage", () => {
	const options: UsageOptions = { ignoreCase: false, glob: [], includeIgnored: false, exclude: [], limit: 10, topFiles: 5 };

	interface Call {
		command: string;
		args: string[];
		allowNoMatches: boolean | undefined;
	}

	let calls: Call[] = [];

	// binaryVersion caches per binary name in a module-level map; each test starts clean.
	beforeEach(() => {
		calls = [];
		versionCache.delete("rg");
	});

	function stub(search: BinaryResult, version: BinaryResult = { ok: true, text: "ripgrep 14.1.0\n" }): RunBinary {
		return async (command, args, _cwd, allowNoMatches) => {
			calls.push({ command, args: [...args], allowNoMatches });
			return args.length === 1 && args[0] === "--version" ? version : search;
		};
	}

	function searchCall(): Call {
		const call = calls.find((entry) => !(entry.args.length === 1 && entry.args[0] === "--version"));
		if (!call) throw new Error("no rg search call was made");
		return call;
	}

	test("no ripgrep on PATH short circuits", async () => {
		const run = stub({ ok: true, text: "" }, { ok: false, text: "" });
		expect(await actionUsage(run, cwd, [cwd], cwd, ["bar"], options)).toBe("repo usage requires ripgrep (rg) on PATH.");
	});

	test("empty and oversized name lists are rejected", async () => {
		const run = stub({ ok: true, text: "" });
		expect(await actionUsage(run, cwd, [cwd], cwd, ["  ", ""], options)).toBe("usage needs names: [\"symbolA\", \"symbolB\"].");
		const many = Array.from({ length: 61 }, (_, index) => `n${index}`);
		expect(await actionUsage(run, cwd, [cwd], cwd, many, options)).toBe("usage takes at most 60 names (got 61); split the list.");
	});

	test("a failed rg search is reported, not thrown", async () => {
		const run = stub({ ok: false, text: "boom" });
		expect(await actionUsage(run, cwd, [cwd], cwd, ["bar"], options)).toBe("rg failed: boom");
	});

	test("the rg argument list never sorts and asks for match records", async () => {
		await actionUsage(stub({ ok: true, text: "" }), cwd, [cwd], cwd, ["bar", "foobar"], options);
		const search = searchCall();
		expect(search.command).toBe("rg");
		expect(search.args).not.toContain("--sort");
		expect(search.args.some((arg) => arg.startsWith("--sort"))).toBe(false);
		expect(search.args).toContain("--json");
		expect(search.args).toContain("--no-config");
		expect(search.args).toContain("--hidden");
		// Counts come from JSON match records aggregated in JS, so grep's own modes are absent.
		expect(search.args).not.toContain("--files-with-matches");
		expect(search.args).not.toContain("--count-matches");
		expect(search.args).not.toContain("--count");
		expect(search.args[search.args.indexOf("--regexp") + 1]).toBe("(?:\\bfoobar\\b|\\bbar\\b)");
		expect(search.args.slice(-2)).toEqual(["--", "."]);
		expect(search.allowNoMatches).toBe(true);
	});

	test("options become rg flags in a fixed order", async () => {
		await actionUsage(stub({ ok: true, text: "" }), cwd, [cwd], cwd, ["bar"], {
			...options,
			ignoreCase: true,
			fileType: "ts",
			glob: ["*.ts"],
			exclude: ["vendor"],
			includeIgnored: true,
		});
		const args = searchCall().args;
		expect(args).toContain("--ignore-case");
		expect(args[args.indexOf("--type") + 1]).toBe("ts");
		const globs = args.reduce<string[]>((all, arg, index) => (args[index - 1] === "--glob" ? [...all, arg] : all), []);
		expect(globs.slice(0, 2)).toEqual(["*.ts", "!vendor"]);
		expect(args).toContain("--no-ignore");
		expect(globs).not.toContain("!node_modules/**"); // includeIgnored drops the skip dirs
		expect(globs).toContain("!.git/**"); // repository metadata is always skipped
	});

	test("a successful sweep renders counts, the no-match list and top files", async () => {
		const run = stub({ ok: true, text: sweep });
		const text = await actionUsage(run, cwd, [cwd], cwd, ["bar", "absent"], options);
		const lines = text.split("\n");
		expect(lines[0]).toBe("usage: 2 name(s) in .  -  3 match(es), 2 file(s)");
		expect(text).toContain("no match: absent");
		expect(text).toContain("  bar: 2x src/b.ts, 1x src/a.ts");
		expect(text).toContain("~ = first match, not a verified definition; use clice_query definition for C/C++.");
	});

	test("names are trimmed and de-duplicated before the sweep", async () => {
		const run = stub({ ok: true, text: "" });
		const text = await actionUsage(run, cwd, [cwd], cwd, [" bar ", "bar", ""], options);
		expect(text.split("\n")[0]).toBe("usage: 1 name(s) in .  -  0 match(es), 0 file(s)");
		expect(text).toContain("no match: bar");
		expect(text).not.toContain("top files:");
		expect(searchCall().args[searchCall().args.indexOf("--regexp") + 1]).toBe("(?:\\bbar\\b)");
	});
});
