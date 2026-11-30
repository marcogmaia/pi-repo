import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { MAX_DOC_BYTES } from "../../src/constants.ts";
import {
	actionData,
	DATA_EXTENSIONS,
	dataCandidates,
	dataKeys,
	flattenDataValue,
	MAX_DATA_FILES,
	MAX_DATA_KEYS,
	parseSectionKeys,
	renderDataInventory,
	renderDataParity,
	tomlValueType,
} from "../../src/describe/data.ts";

import type { DataFile } from "../../src/describe/data.ts";

// Fixtures live next to this file: test/describe/fixtures/data
const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const dataDir = join(fixtures, "data");
const parityPattern = "overlap-*.json"; // the two fixtures used for cross-file parity
const walkOptions = { maxDepth: 5, includeDirs: false };
const squash = (line: string) => line.replace(/\s+/g, " ").trim();

const tempRoots: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

afterAll(() => {
	for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function flatten(value: unknown): Map<string, string> {
	const out = new Map<string, string>();
	flattenDataValue(value, "", out, 0);
	return out;
}

function keysOf(file: string): Map<string, string> {
	const result = dataKeys(file);
	if ("error" in result) throw new Error(`${file}: ${result.error}`);
	return result.keys;
}

describe("flattenDataValue", () => {
	test("nested objects flatten to dotted keys with a type per leaf", () => {
		expect([...flatten({ a: { b: 1 }, c: "x", d: true, e: null }).entries()]).toEqual([
			["a", "object"],
			["a.b", "number"],
			["c", "string"],
			["d", "bool"],
			["e", "null"],
		]);
	});

	test("an array of primitives is a single array key", () => {
		expect([...flatten({ ports: [80, 443] }).entries()]).toEqual([["ports[]", "array"]]);
	});

	test("an array of objects becomes an object key with flattened children", () => {
		expect([...flatten({ list: [{ id: 1 }] }).entries()]).toEqual([
			["list[]", "object"],
			["list[].id", "number"],
		]);
	});

	test("a nested array keeps stacking brackets", () => {
		expect([...flatten({ a: [[1]] }).entries()]).toEqual([
			["a[]", "object"],
			["a[][]", "array"],
		]);
	});

	test("a root array or root scalar has no key to name", () => {
		expect(flatten([1, 2]).size).toBe(0);
		expect(flatten("scalar").size).toBe(0);
	});

	test("nesting deeper than 24 levels is cut off", () => {
		let deep: unknown = { leaf: 1 };
		for (let index = 0; index < 30; index += 1) deep = { a: deep };
		const keys = [...flatten(deep).keys()];
		expect(keys).toHaveLength(24);
		expect(keys[keys.length - 1]).toBe(Array.from({ length: 24 }, () => "a").join("."));
	});
});

describe("tomlValueType", () => {
	test("classifies every toml value shape", () => {
		expect(tomlValueType("\"text\"")).toBe("string");
		expect(tomlValueType("'literal'")).toBe("string");
		expect(tomlValueType("[1, 2]")).toBe("array");
		expect(tomlValueType("{ a = 1 }")).toBe("table");
		expect(tomlValueType("true")).toBe("bool");
		expect(tomlValueType("false")).toBe("bool");
		expect(tomlValueType("1")).toBe("number");
		expect(tomlValueType("-12")).toBe("number");
		expect(tomlValueType("+3.5")).toBe("number");
		expect(tomlValueType("bare")).toBe("value");
	});

	test("trims before classifying", () => {
		expect(tomlValueType("   \"x\"  ")).toBe("string");
		expect(tomlValueType("")).toBe("value");
	});
});

describe("parseSectionKeys", () => {
	test("ini sections apply to every following key until the next header", () => {
		const text = ["; comment", "# comment", "// comment", "top = 1", "[Window]", "width = 100", "[Window][Debug]", "enabled = true"].join("\n");
		expect([...parseSectionKeys(text, "ini").entries()]).toEqual([
			["top", "value"],
			["Window", "table"],
			["Window.width", "value"],
			["Window.Debug", "table"],
			["Window.Debug.enabled", "value"],
		]);
	});

	test("toml types each value and marks array tables", () => {
		const text = ["title = \"parity\"", "count = 3", "flagged = true", "tags = [\"a\"]", "[owner]", "name = \"marco\"", "[[items]]", "id = 1"].join("\n");
		expect([...parseSectionKeys(text, "toml").entries()]).toEqual([
			["title", "string"],
			["count", "number"],
			["flagged", "bool"],
			["tags", "array"],
			["owner", "table"],
			["owner.name", "string"],
			["items[]", "table[]"],
			["items[].id", "number"],
		]);
	});

	test("a toml table must sit at column 0; an indented one is not a header", () => {
		const keys = parseSectionKeys("top = 1\n  [indented]\n  key = 2\n[real]\n  last = 3\n", "toml");
		expect([...keys.entries()]).toEqual([
			["top", "number"],
			["key", "number"],
			["real", "table"],
			["real.last", "number"],
		]);
		expect(keys.has("indented")).toBe(false);
	});

	test("an indented ini header still opens a section", () => {
		expect([...parseSectionKeys("  [Section]\n  width = 1\n", "ini").entries()]).toEqual([
			["Section", "table"],
			["Section.width", "value"],
		]);
	});

	test("lines without a key/value pair are ignored", () => {
		expect([...parseSectionKeys("[a]\nnot a pair\n= 1\n", "ini").entries()]).toEqual([["a", "table"]]);
	});
});

describe("dataKeys", () => {
	test("flattens a real nested json fixture", () => {
		expect([...keysOf(join(dataDir, "nested.json")).entries()]).toEqual([
			["name", "string"],
			["server", "object"],
			["server.host", "string"],
			["server.ports[]", "array"],
			["server.services[]", "object"],
			["server.services[].id", "number"],
			["server.services[].enabled", "bool"],
			["empty", "object"],
			["missing", "null"],
		]);
	});

	test("parses the toml and ini fixtures", () => {
		expect([...keysOf(join(dataDir, "parity.toml")).entries()]).toEqual([
			["title", "string"],
			["count", "number"],
			["flagged", "bool"],
			["tags", "array"],
			["owner", "table"],
			["owner.name", "string"],
			["items[]", "table[]"],
			["items[].id", "number"],
		]);
		expect([...keysOf(join(dataDir, "app.ini")).entries()]).toEqual([
			["top", "value"],
			["Window", "table"],
			["Window.width", "value"],
			["Window.height", "value"],
			["Window.Debug", "table"],
			["Window.Debug.enabled", "value"],
		]);
	});

	test(".cfg and .conf are read as ini", () => {
		const dir = tempDir("pi-repo-data-cfg-");
		const file = join(dir, "tool.cfg");
		writeFileSync(file, "[a]\nb = 1\n");
		expect([...keysOf(file).entries()]).toEqual([["a", "table"], ["a.b", "value"]]);
	});

	test("invalid json reports the parse error instead of throwing", () => {
		const result = dataKeys(join(dataDir, "broken.json"));
		expect("error" in result).toBe(true);
		if ("error" in result) expect(result.error.startsWith("invalid JSON (")).toBe(true);
	});

	test("an unknown extension is rejected", () => {
		expect(dataKeys(join(dataDir, "unsupported.txt"))).toEqual({ error: "unsupported extension .txt" });
	});

	test("a missing file reports the file system error", () => {
		const result = dataKeys(join(dataDir, "missing.json"));
		expect("error" in result).toBe(true);
		if ("error" in result) expect(result.error.length).toBeGreaterThan(0);
	});

	test("a file over the doc cap is refused before parsing", () => {
		const dir = tempDir("pi-repo-data-big-");
		const file = join(dir, "big.json");
		writeFileSync(file, "{}".padEnd(MAX_DOC_BYTES + 1, " "));
		expect(dataKeys(file)).toEqual({ error: "larger than 256.0 KB, not parsed" });
	});
});

describe("renderDataParity", () => {
	const fileA: DataFile = { rel: "a.json", keys: new Map([["shared", "number"], ["onlyA", "bool"]]) };
	const fileB: DataFile = { rel: "b.json", keys: new Map([["shared", "number"]]) };

	test("a key present in one file and missing in another is named", () => {
		const lines = renderDataParity([fileA, fileB], ["shared", "onlyA"]);
		expect(lines[0]).toBe("");
		expect(lines[1]).toContain("present");
		expect(squash(lines[2]!)).toBe("shared 2/2 -");
		expect(squash(lines[3]!)).toBe("onlyA 1/2 b.json");
	});

	test("more than four missing files collapse to a count", () => {
		const empty = Array.from({ length: 6 }, (_, index) => ({ rel: `f${index}.json`, keys: new Map() }));
		expect(squash(renderDataParity(empty, ["gone"])[2]!)).toBe("gone 0/6 f0.json, f1.json, f2.json, f3.json +2");
	});

	test("the key column is padded so the counts line up", () => {
		const lines = renderDataParity([fileA], ["onlyA", "shared"]);
		expect(lines[2]!.indexOf("1/1")).toBe(lines[3]!.indexOf("1/1"));
		expect(lines[2]!.indexOf("1/1")).toBeGreaterThan(40);
	});
});

describe("renderDataInventory", () => {
	const loaded: DataFile[] = [
		{ rel: "one.json", keys: new Map([["a", "number"], ["b", "number"]]) },
		{ rel: "two.json", keys: new Map([["b", "string"]]) },
	];
	const union = new Map([
		["a", { type: "number", files: new Set(["one.json"]) }],
		["b", { type: "mixed", files: new Set(["one.json", "two.json"]) }],
	]);

	test("sorts keys and reports type and file count", () => {
		const lines = renderDataInventory(loaded, union, 10);
		expect(lines[0]).toBe("");
		expect(lines[1]).toContain("type");
		expect(squash(lines[2]!)).toBe("a number 1");
		expect(squash(lines[3]!)).toBe("b mixed 2");
	});

	test("truncates at the limit and reports the parity gap", () => {
		const lines = renderDataInventory(loaded, union, 1);
		expect(lines).toContain("... 1 more key(s) (raise limit).");
		expect(lines).toContain("parity: 1 of 2 key(s) are not in every file");
		expect(lines.some((line) => squash(line) === "two.json 1 key(s) missing 1: a")).toBe(true);
	});

	test("a single file has no parity section", () => {
		const lines = renderDataInventory([loaded[0]!], new Map([["a", union.get("a")!]]), 10);
		expect(lines.some((line) => line.includes("parity:"))).toBe(false);
	});
});

describe("dataCandidates", () => {
	test("a sole file root is used as-is without a walk", () => {
		const file = join(dataDir, "parity.toml");
		expect(dataCandidates(dataDir, [file], undefined, walkOptions)).toEqual({
			files: [{ abs: file, rel: "parity.toml", dir: false }],
			capped: false,
		});
	});

	test("a directory root keeps only data extensions", () => {
		expect([...DATA_EXTENSIONS].sort()).toEqual(["cfg", "conf", "ini", "json", "toml"]);
		// Compared as a set: the sort inside dataCandidates is localeCompare, which is not
		// guaranteed to rank every pair the same way on every host.
		const rels = dataCandidates(dataDir, [dataDir], undefined, walkOptions).files.map((file) => file.rel).sort();
		expect(rels).toEqual(["app.ini", "broken.json", "nested.json", "overlap-a.json", "overlap-b.json", "parity.toml"]);
	});

	test("a pattern filters by path or by bare name", () => {
		expect(dataCandidates(dataDir, [dataDir], "*.toml", walkOptions).files.map((file) => file.rel)).toEqual(["parity.toml"]);
		const dir = tempDir("pi-repo-data-sub-");
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, "sub", "config.json"), "{}\n");
		// rel is "sub/config.json", so only the bare-name fallback can match "config.json".
		expect(dataCandidates(dir, [dir], "config.json", walkOptions).files.map((file) => file.rel)).toEqual(["sub/config.json"]);
	});

	test("the candidate list is capped at MAX_DATA_FILES", () => {
		const dir = tempDir("pi-repo-data-many-");
		for (let index = 0; index < MAX_DATA_FILES + 1; index += 1) writeFileSync(join(dir, `f${index}.json`), "{}\n");
		const { files } = dataCandidates(dir, [dir], undefined, walkOptions);
		expect(files).toHaveLength(MAX_DATA_FILES);
		const text = actionData(dir, [dir], dir, undefined, [], 10, walkOptions);
		expect(text).toContain(`note: only the first ${MAX_DATA_FILES} files were read (narrow with pattern or path).`);
	});
});

describe("actionData", () => {
	test("inventory mode lists keys and names the files it could not parse", () => {
		const text = actionData(dataDir, [dataDir], dataDir, undefined, [], 5, walkOptions);
		const lines = text.split("\n");
		expect(lines[0]).toBe("data: 5 file(s), 28 distinct key(s) in .");
		expect(text).toContain("... 23 more key(s) (raise limit).");
		expect(text).toContain("skipped:");
		expect(text).toContain("broken.json: invalid JSON (");
	});

	test("parity mode shows a key present in one file and missing in another", () => {
		const text = actionData(dataDir, [dataDir], dataDir, parityPattern, ["shared", "onlyA", "nested.y", "absent"], 50, walkOptions);
		const rows = text.split("\n").map(squash);
		expect(rows[0]).toBe("data: 2 file(s), 5 distinct key(s) in .");
		expect(rows).toContain("shared 2/2 -");
		expect(rows).toContain("onlyA 1/2 overlap-b.json");
		expect(rows).toContain("nested.y 1/2 overlap-a.json");
		expect(rows).toContain("absent 0/2 overlap-a.json, overlap-b.json");
	});

	test("the requested key list is capped at MAX_DATA_KEYS", () => {
		const requested = Array.from({ length: MAX_DATA_KEYS + 25 }, (_, index) => `k${index}`);
		const text = actionData(dataDir, [dataDir], dataDir, parityPattern, requested, 5, walkOptions);
		const rows = text.split("\n").filter((line) => /^k\d+ /.test(line));
		expect(rows).toHaveLength(MAX_DATA_KEYS);
		expect(rows.some((line) => line.startsWith("k199 "))).toBe(true);
		expect(rows.some((line) => line.startsWith("k200 "))).toBe(false);
		expect(text).toContain(`note: only the first ${MAX_DATA_KEYS} requested key(s) were checked.`);
	});

	test("a pattern that only matches an unsupported file reports it as skipped", () => {
		const text = actionData(dataDir, [dataDir], dataDir, "*.txt", [], 5, walkOptions);
		expect(text).toContain("No parseable data files under .");
		expect(text).toContain("unsupported.txt: unsupported extension .txt");
	});

	test("a directory with no data files says so", () => {
		const dir = tempDir("pi-repo-data-none-");
		writeFileSync(join(dir, "notes.md"), "# nope\n");
		expect(actionData(dir, [dir], dir, undefined, [], 5, walkOptions)).toBe("No data files (.json/.ini/.toml) under ..");
	});

	test("CURRENT BEHAVIOR: multiple explicit file roots find nothing", () => {
		// roots.length !== 1, so each root is walked; readdirSync on a file fails, the failure is
		// swallowed, and the command reports no data files even though both files are parseable.
		const roots = [join(dataDir, "parity.toml"), join(dataDir, "nested.json")];
		expect(actionData(dataDir, roots, dataDir, undefined, [], 5, walkOptions)).toBe(
			"No data files (.json/.ini/.toml) under parity.toml, nested.json.",
		);
	});

	test("a nested directory of data files keeps walking", () => {
		const dir = tempDir("pi-repo-data-nested-");
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, "sub", "a.json"), '{ "k": 1 }\n');
		const text = actionData(dir, [dir], dir, undefined, [], 10, walkOptions);
		expect(text.split("\n")[0]).toBe("data: 1 file(s), 1 distinct key(s) in .");
		expect(text).toContain("k");
	});
});
