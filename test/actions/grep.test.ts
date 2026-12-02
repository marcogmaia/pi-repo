import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { renderGrepLines } from "../../src/actions/grep.ts";

const cwd = process.cwd();

function record(type: "match" | "context", path: string, lineNumber: number, text: string): string {
	return JSON.stringify({
		type,
		data: { path: { text: path }, lines: { text: `${text}\r\n` }, line_number: lineNumber },
	});
}

describe("repo grep line output", () => {
	test("groups matches by rebased file and keeps repeated source text at distinct locations", () => {
		const text = renderGrepLines(cwd, join(cwd, "src"), [
			JSON.stringify({ type: "begin", data: {} }),
			record("match", "src/gui/a.cpp", 7, "  TARGET();"),
			record("match", "src/gui/a.cpp", 15, "  TARGET();"),
			record("match", "src/gui/b.cpp", 3, "  TARGET();"),
			JSON.stringify({ type: "summary", data: {} }),
		].join("\n"), "TARGET", 3);
		expect(text).toBe([
			"3 match lines for /TARGET/ (paths relative to src):",
			"gui/a.cpp",
			"> 7    TARGET();",
			"> 15    TARGET();",
			"",
			"gui/b.cpp",
			"> 3    TARGET();",
		].join("\n"));
	});

	test("shows ripgrep's shared context once, preserving source order, indentation and gaps", () => {
		const path = "src/a.cpp";
		const text = renderGrepLines(cwd, cwd, [
			record("context", path, 3, ""),
			record("match", path, 4, "\tTARGET();"),
			record("context", path, 5, "\tcheck();"),
			record("match", path, 6, "\tTARGET();"),
			record("context", path, 7, "}"),
			record("match", path, 21, "TARGET();"),
		].join("\n"), "TARGET", 6);
		expect(text).toBe([
			"3 match lines + 3 context lines for /TARGET/:",
			path,
			"  3  ",
			"> 4  \tTARGET();",
			"  5  \tcheck();",
			"> 6  \tTARGET();",
			"  7  }",
			"> 21  TARGET();",
		].join("\n"));
	});

	test("keeps later matches and chooses nearest context across files, breaking ties in source order", () => {
		const text = renderGrepLines(cwd, cwd, [
			record("context", "a.cpp", 1, "far"),
			record("context", "a.cpp", 2, "farther than the other file's context"),
			record("context", "a.cpp", 3, "near"),
			record("match", "a.cpp", 4, "TARGET();"),
			record("context", "b.cpp", 10, "near"),
			record("match", "b.cpp", 11, "TARGET();"),
			record("context", "b.cpp", 12, "tied but later"),
		].join("\n"), "TARGET", 4);
		expect(text).toBe([
			"2 match lines + 5 context lines for /TARGET/:",
			"a.cpp",
			"  3  near",
			"> 4  TARGET();",
			"",
			"b.cpp",
			"  10  near",
			"> 11  TARGET();",
			"... 3 context lines omitted (raise limit).",
		].join("\n"));
	});

	test("counts omitted matches separately from context when matches alone exceed the limit", () => {
		const output = [
			record("context", "a.cpp", 1, "before"),
			record("match", "a.cpp", 2, "TARGET();"),
			record("context", "a.cpp", 3, "after"),
			record("match", "b.cpp", 4, "TARGET();"),
		].join("\n");
		expect(renderGrepLines(cwd, cwd, output, "TARGET", 1)).toBe([
			"2 match lines + 2 context lines for /TARGET/:",
			"a.cpp",
			"> 2  TARGET();",
			"... 1 match line and 2 context lines omitted (raise limit).",
		].join("\n"));
		expect(renderGrepLines(cwd, cwd, output, "TARGET", 0)).toBe([
			"2 match lines + 2 context lines for /TARGET/:",
			"... 2 match lines and 2 context lines omitted (raise limit).",
		].join("\n"));
	});

	test("leaves the no-match response to the action", () => {
		expect(renderGrepLines(cwd, cwd, '{"type":"summary","data":{}}', "TARGET", 60)).toBeUndefined();
	});
});
