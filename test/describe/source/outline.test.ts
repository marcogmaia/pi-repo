import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { MAX_DOC_BYTES } from "../../../src/constants.ts";
import {
	actionOutline,
	applyBraces,
	CPP_OUTLINE,
	enclosingScope,
	INI_OUTLINE,
	joinContinuations,
	lineOpenScope,
	MARKDOWN_OUTLINE,
	matchOutlineRule,
	maskSourceLines,
	outlineLanguage,
	outlineScopeLabel,
	outlineSingleFile,
	outlineSymbols,
	parenBalance,
	renderOutlineTable,
	summarizeKinds,
} from "../../../src/describe/source/outline.ts";

import type { OutlineScope, OutlineSymbol } from "../../../src/describe/source/outline.ts";

// Fixtures live next to this file: test/describe/fixtures/outline
const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
const outlineDir = join(fixtures, "outline");
const walkOptions = { maxDepth: 20, includeDirs: false };

const tempRoots: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

afterAll(() => {
	for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function linesOf(name: string): string[] {
	return readFileSync(join(outlineDir, name), "utf8").split(/\r?\n/);
}

function languageOf(name: string): ReturnType<typeof outlineLanguage> {
	const language = outlineLanguage(join(outlineDir, name));
	if (!language) throw new Error(`no outline language for ${name}`);
	return language;
}

function outlineOf(name: string, depth: number) {
	return outlineSymbols(linesOf(name), languageOf(name)!, depth);
}

// "line:kind:name" so a test asserts the symbol, its kind and its line number at once.
const table = (symbols: OutlineSymbol[]) => symbols.map((symbol) => `${symbol.line}:${symbol.kind}:${symbol.name}`);

describe("outlineLanguage", () => {
	test("classifies brace languages with indent depth", () => {
		const cpp = outlineLanguage("src/Widget.cpp");
		expect(cpp).toMatchObject({ depthMode: "indent", braces: true });
		expect(cpp!.rules).toHaveLength(CPP_OUTLINE.length);
		expect(outlineLanguage("Tool.PS1")).toMatchObject({ depthMode: "indent", braces: true });
	});

	test("C headers get the field rules that implementation files do not", () => {
		const header = outlineLanguage("src/Widget.hpp")!;
		const source = outlineLanguage("src/Widget.cpp")!;
		expect(header.rules.length).toBe(source.rules.length + 1);
		expect(header.rules.some((rule) => rule.kind === "data")).toBe(true);
		expect(source.rules.some((rule) => rule.kind === "data")).toBe(false);
	});

	test("data and prose formats are inventoried at every depth", () => {
		for (const name of ["README.md", "config.json", "app.ini", "Cargo.toml", "build.cmake", "CMakeLists.txt"]) {
			expect(outlineLanguage(name)).toMatchObject({ braces: false, depthMode: "all" });
		}
	});

	test("returns undefined for a file it has no rules for", () => {
		expect(outlineLanguage("notes.txt")).toBeUndefined();
		expect(outlineLanguage("Makefile")).toBeUndefined();
		expect(outlineLanguage(".clang-format")).toBeUndefined();
	});
});

describe("maskSourceLines", () => {
	test("keeps every newline so line numbers survive", () => {
		const lines = ["a", "/*", "}", "*/", "b"];
		const masked = maskSourceLines(lines);
		expect(masked).toHaveLength(lines.length);
		expect(masked[0]).toBe("a");
		expect(masked[4]).toBe("b");
		expect(masked.join("\n").split("\n")).toHaveLength(5);
		expect(masked.join("")).not.toContain("}");
	});

	test("blanks a block comment that holds braces", () => {
		const masked = maskSourceLines(linesOf("comments-braces.cpp"));
		expect(masked[3]).toBe("  "); // the "/*" opener
		expect(masked[4]).not.toContain("{"); // "... an opening brace {"
		expect(masked[5]).not.toContain("}"); // "... and a closing brace }"
		expect(masked[7]).toBe("int afterComments() {"); // code after the comment is untouched
	});

	test("blanks a line comment to the end of that line only", () => {
		const masked = maskSourceLines(["// } { brace", "int keep() {", "}"]);
		expect(masked[0].trim()).toBe("");
		expect(masked[0]).not.toContain("}");
		expect(masked[1]).toBe("int keep() {");
	});

	test("blanks a C++ raw string, braces and all, up to its terminator", () => {
		const masked = maskSourceLines(linesOf("raw-string-braces.cpp"));
		expect(masked[3].trim()).toBe("return"); // "    return R\"glsl("
		expect(masked.slice(4, 9).every((line) => line.trim() === "")).toBe(true); // shader body
		expect(masked[9].trim()).toBe(";"); // only the ";" after )glsl" survives
		expect(masked[10]).toBe("}"); // code after the raw string is untouched
		expect(masked[12]).toBe("int afterRawString() {");
	});

	test("blanks a backtick template literal across newlines", () => {
		const masked = maskSourceLines(linesOf("template-braces.ts"));
		expect(masked[0]).toBe("export function buildTemplate(name: string): string {");
		expect(masked[1].trim()).toBe("const text ="); // "	const text = `"
		expect(masked[2].trim()).toBe("");
		expect(masked[3].trim()).toBe("");
		expect(masked[4].trim()).toBe(";");
		expect(masked[6]).toBe("}");
	});

	test("an escaped quote does not end the string early", () => {
		const source = "const s = \"a\\\"b\"; tail";
		const masked = maskSourceLines([source, "next"]);
		expect(masked[0]).toHaveLength(source.length);
		expect(masked[0].endsWith("; tail")).toBe(true);
		expect(masked[0]).not.toContain("\"");
		expect(masked[1]).toBe("next");
	});

	test("a quote left open at end of line does not swallow the next lines", () => {
		const masked = maskSourceLines(["const s = 'open", "const t = 1;"]);
		expect(masked[1]).toBe("const t = 1;");
	});
});

describe("parenBalance", () => {
	test("counts parentheses only", () => {
		expect(parenBalance("f(a) {")).toBe(0);
		expect(parenBalance("f(a,")).toBe(1);
		expect(parenBalance("): string {")).toBe(-1);
		expect(parenBalance("{ [ ] } no parens")).toBe(0);
	});
});

describe("joinContinuations", () => {
	test("joins a multi-line signature onto its first line", () => {
		const allLines = linesOf("multi-line-signature.ts");
		const rows = joinContinuations(allLines, maskSourceLines(allLines));
		expect(rows[0].line).toBe(1);
		expect(rows[0].text).toContain("buildReport(");
		expect(rows[0].text).toContain("label?: string,");
		expect(rows[0].text.endsWith("): string {")).toBe(true);
		expect(rows[1].line).toBe(6);
		expect(rows[1].text).toBe("\tconst local = first + second;");
	});

	test("leaves single-line statements alone", () => {
		const allLines = ["const a = 1;", "const b = 2;"];
		const rows = joinContinuations(allLines, maskSourceLines(allLines));
		expect(rows.map((row) => [row.line, row.text])).toEqual([[1, "const a = 1;"], [2, "const b = 2;"]]);
	});

	test("stops at the line that closes the parameter list", () => {
		const allLines = ["function f(", "  a: string,", ") {", "  body();", "}"];
		const rows = joinContinuations(allLines, maskSourceLines(allLines));
		expect(rows[0].text).toBe("function f( a: string, ) {");
		expect(rows.map((row) => row.line)).toEqual([1, 4, 5]);
	});
});

describe("enclosingScope", () => {
	test("a nested scope inherits fn from either fn or type", () => {
		expect(enclosingScope([])).toBe("neutral");
		expect(enclosingScope(["fn"])).toBe("fn");
		expect(enclosingScope(["type"])).toBe("fn");
		expect(enclosingScope(["fn", "neutral"])).toBe("neutral");
		expect(enclosingScope(["type", "fn"])).toBe("fn");
	});
});

describe("lineOpenScope", () => {
	test("the declaration kind decides the scope its brace opens", () => {
		expect(lineOpenScope("class A {", { kind: "type" }, [])).toBe("type");
		expect(lineOpenScope("enum E {", { kind: "enum" }, [])).toBe("type");
		expect(lineOpenScope("void f() {", { kind: "fn" }, [])).toBe("fn");
		expect(lineOpenScope("A(): x(1) {", { kind: "ctor" }, [])).toBe("fn");
	});

	test("a call argument object literal inherits the enclosing scope", () => {
		expect(lineOpenScope("registerTool({", undefined, ["fn"])).toBe("fn");
		expect(lineOpenScope("registerTool({", undefined, [])).toBe("neutral");
	});

	test("a bare brace after a call is a body, a bare brace alone is not", () => {
		expect(lineOpenScope("if (ready) {", undefined, [])).toBe("fn");
		expect(lineOpenScope("const config = {", undefined, ["fn"])).toBe("fn");
		expect(lineOpenScope("const config = {", undefined, [])).toBe("neutral");
		expect(lineOpenScope("no brace here", undefined, ["type"])).toBe("fn");
	});
});

describe("applyBraces", () => {
	test("pops on close and gives the first open brace the declared scope", () => {
		const scopes: OutlineScope[] = [];
		applyBraces("{ inner { } }", scopes, "fn");
		expect(scopes).toEqual([]);
	});

	test("a second brace on the same line inherits the enclosing scope", () => {
		const scopes: OutlineScope[] = [];
		applyBraces("{ {", scopes, "fn");
		expect(scopes).toEqual(["fn", "fn"]);
	});

	test("an unmatched close does not throw", () => {
		const scopes: OutlineScope[] = [];
		expect(() => applyBraces("}}}", scopes, "fn")).not.toThrow();
		expect(scopes).toEqual([]);
	});
});

describe("matchOutlineRule", () => {
	test("returns the first matching rule with its kind and name", () => {
		expect(matchOutlineRule("int main() {", CPP_OUTLINE)).toEqual({ kind: "fn", name: "main" });
		expect(matchOutlineRule("    Widget(int w) {", CPP_OUTLINE)).toEqual({ kind: "ctor", name: "Widget" });
	});

	test("statements that look like declarations are skipped", () => {
		expect(matchOutlineRule("    if (ready) {", CPP_OUTLINE)).toBeUndefined();
		expect(matchOutlineRule("return", [{ regex: /^(\w+)/, kind: "fn" }])).toBeUndefined();
	});

	test("an empty capture is not a symbol", () => {
		expect(matchOutlineRule("", [{ regex: /^(\w*)$/, kind: "fn" }])).toBeUndefined();
	});

	test("markdown turns the hash run into the kind", () => {
		expect(matchOutlineRule("### Deep", MARKDOWN_OUTLINE)).toEqual({ kind: "h3", name: "Deep" });
	});

	test("a packed ini section normalizes to a dotted name", () => {
		expect(matchOutlineRule("[Window][Debug]", INI_OUTLINE)).toEqual({ kind: "section", name: "Window.Debug" });
	});
});

describe("outlineSymbols: braces inside comments", () => {
	test("a block comment and a line comment holding braces open no scope", () => {
		// Unmasked, the trailing "/* { */" would leave one scope open at EOF.
		const { symbols, unclosed } = outlineOf("comments-braces.cpp", 2);
		expect(table(symbols)).toEqual(["8:fn:afterComments", "14:fn:finalFunction"]);
		expect(unclosed).toBe(0);
	});
});

describe("outlineSymbols: braces inside literals", () => {
	test("a C++ raw string full of braces leaves the scope stack balanced", () => {
		// Unmasked, the shader body has one more "{" than "}" and would leave a scope open.
		const { symbols, unclosed } = outlineOf("raw-string-braces.cpp", 2);
		expect(table(symbols)).toEqual(["3:fn:shader", "13:fn:afterRawString"]);
		expect(unclosed).toBe(0);
	});

	test("a template literal full of braces leaves the scope stack balanced", () => {
		const { symbols, unclosed } = outlineOf("template-braces.ts", 2);
		expect(table(symbols)).toEqual(["1:fn:buildTemplate", "9:value:afterTemplate"]);
		expect(unclosed).toBe(0);
	});
});

describe("outlineSymbols: multi-line signatures", () => {
	test("a signature whose open brace is lines below the name is still one symbol", () => {
		const { symbols, unclosed } = outlineOf("multi-line-signature.ts", 2);
		expect(table(symbols)).toEqual(["1:fn:buildReport", "10:fn:later"]);
		expect(unclosed).toBe(0);
	});

	test("locals inside the joined function body stay out of the outline", () => {
		const names = outlineOf("multi-line-signature.ts", 2).symbols.map((symbol) => symbol.name);
		expect(names).not.toContain("local");
	});
});

describe("outlineSymbols: class bodies", () => {
	test("methods are listed once and the class is not double counted", () => {
		const { symbols, unclosed } = outlineOf("class-methods.ts", 2);
		expect(table(symbols)).toEqual(["1:class:Shaper", "2:method:describe", "7:method:area", "11:method:reload"]);
		expect(symbols.filter((symbol) => symbol.name === "Shaper")).toHaveLength(1);
		expect(symbols.map((symbol) => symbol.indent)).toEqual([0, 1, 1, 1]);
		expect(unclosed).toBe(0);
	});

	test("a local const inside a method body is not a symbol", () => {
		expect(outlineOf("class-methods.ts", 2).symbols.some((symbol) => symbol.name === "options")).toBe(false);
	});

	test("CURRENT BEHAVIOR: depth 1 does not hide TypeScript class members", () => {
		// "class" is kind "class", not "type", so the class brace opens a neutral scope and
		// the depth<2 && insideType filter never fires. Members leak into a depth-1 outline.
		expect(table(outlineOf("class-methods.ts", 1).symbols)).toEqual(table(outlineOf("class-methods.ts", 2).symbols));
	});

	test("CURRENT BEHAVIOR: a parameter object type literal desyncs the scope stack", () => {
		// The braces of "{ spaced: boolean }" are counted, so the body brace opens a neutral
		// scope instead of "fn" and the body local "leaky" is reported as a symbol.
		expect(table(outlineOf("param-type-literal.ts", 2).symbols)).toEqual(["1:fn:withOptions", "4:value:leaky"]);
	});
});

describe("outlineSymbols: C++ headers", () => {
	test("a type scope hides members at depth 1 and shows them at depth 2", () => {
		expect(table(outlineOf("shapes.hpp", 1).symbols)).toEqual(["1:type:Widget", "7:fn:freeFunction"]);
		expect(table(outlineOf("shapes.hpp", 2).symbols)).toEqual([
			"1:type:Widget",
			"3:data:width",
			"4:fn:area",
			"7:fn:freeFunction",
		]);
	});
});

describe("outlineSymbols: unclosed braces", () => {
	test("a file that never closes a scope is reported, not thrown", () => {
		const result = outlineOf("unclosed-brace.ts", 2);
		expect(result.unclosed).toBe(1);
		expect(table(result.symbols)).toEqual(["1:class:HalfOpen", "2:method:broken"]);
	});

	test("lone closing braces do not throw", () => {
		const result = outlineSymbols(["}", "}"], languageOf("unclosed-brace.ts")!, 2);
		expect(result.symbols).toEqual([]);
		expect(result.unclosed).toBe(0);
	});
});

describe("outlineSymbols: non-brace languages", () => {
	test("markdown headings carry their level and ignore depth", () => {
		expect(table(outlineOf("headings.md", 1).symbols)).toEqual([
			"1:h1:Top",
			"2:h2:Nested",
			"3:h3:Deep",
			"7:h2:Trailing hashes",
		]);
	});

	test("an indented, over-long or space-less heading is not a symbol", () => {
		const names = outlineOf("headings.md", 2).symbols.map((symbol) => symbol.name);
		expect(names).not.toContain("Indented");
		expect(names).not.toContain("Seven hashes");
		expect(names).not.toContain("not-a-heading");
	});

	test("json keys are inventoried at every depth", () => {
		const json = ["{", "  \"name\": \"demo\",", "  \"nested\": {", "    \"inner\": 1", "  }", "}", ""];
		expect(table(outlineSymbols(json, outlineLanguage("x.json")!, 1).symbols)).toEqual([
			"2:key:name",
			"3:key:nested",
			"4:key:inner",
		]);
	});

	test("ini sections nest as dotted names and toml array tables are marked", () => {
		const ini = ["[Window]", "width = 100", "[Window][Debug]", "enabled = true", ""];
		expect(table(outlineSymbols(ini, outlineLanguage("x.ini")!, 1).symbols)).toEqual([
			"1:section:Window",
			"2:key:width",
			"3:section:Window.Debug",
			"4:key:enabled",
		]);
		const toml = ["[owner]", "name = \"x\"", "[[items]]", "id = 1", ""];
		expect(table(outlineSymbols(toml, outlineLanguage("x.toml")!, 1).symbols)).toEqual([
			"1:table:owner",
			"2:key:name",
			"3:table[]:items",
			"4:key:id",
		]);
	});

	test("python indentation is the depth", () => {
		const python = ["class Tool:", "    def run(self):", "        pass", "def top():", "    pass", ""];
		expect(table(outlineSymbols(python, outlineLanguage("x.py")!, 1).symbols)).toEqual(["1:class:Tool", "4:fn:top"]);
		expect(table(outlineSymbols(python, outlineLanguage("x.py")!, 2).symbols)).toEqual(["1:class:Tool", "2:fn:run", "4:fn:top"]);
	});

	test("cmake targets, functions and variables are inventoried", () => {
		const cmake = ["project(demo)", "function(my_helper ARG)", "endfunction()", "add_library(core STATIC x.cpp)", "set(MY_VAR 1)", ""];
		expect(table(outlineSymbols(cmake, outlineLanguage("CMakeLists.txt")!, 1).symbols)).toEqual([
			"1:target:demo",
			"2:fn:my_helper",
			"4:target:core",
			"5:var:MY_VAR",
		]);
	});
});

describe("summarizeKinds", () => {
	test("counts kinds, most frequent first", () => {
		expect(summarizeKinds([
			{ line: 1, indent: 0, kind: "fn", name: "a" },
			{ line: 2, indent: 0, kind: "fn", name: "b" },
			{ line: 3, indent: 0, kind: "class", name: "C" },
		])).toBe("fn:2 class:1");
	});

	test("keeps at most six kinds and tolerates an empty outline", () => {
		const symbols = ["a", "b", "c", "d", "e", "f", "g"].map((kind, index) => ({ line: index + 1, indent: 0, kind, name: kind }));
		expect(summarizeKinds(symbols).split(" ")).toHaveLength(6);
		expect(summarizeKinds([])).toBe("");
	});
});

describe("renderOutlineTable", () => {
	const symbols = outlineOf("class-methods.ts", 2).symbols;

	test("renders line, kind and name with the depth-2 nesting indent", () => {
		expect(renderOutlineTable("class-methods.ts", 15, "depth 2", symbols, 10, 0).split("\n")).toEqual([
			"class-methods.ts  (15 lines, 4 symbol(s), depth 2)",
			"    1  class   Shaper",
			"    2  method    describe",
			"    7  method    area",
			"   11  method    reload",
		]);
	});

	test("only indents when the scope label says depth 2", () => {
		expect(renderOutlineTable("x.ts", 7, "depth 1", symbols, 10, 0)).toContain("    2  method  describe");
	});

	test("reports truncated symbols and unclosed scopes", () => {
		const text = renderOutlineTable("x.ts", 7, "depth 1", symbols, 2, 1);
		expect(text).toContain("... 2 more symbol(s) (raise limit).");
		expect(text).toContain("note: 1 unclosed scope(s) at end of file; this outline may be incomplete.");
	});
});

describe("outlineScopeLabel", () => {
	test("non-brace formats are labelled all depths", () => {
		expect(outlineScopeLabel(outlineLanguage("x.md")!, 1)).toBe("all depths");
		expect(outlineScopeLabel(outlineLanguage("x.ts")!, 3)).toBe("depth 3");
	});
});

describe("outlineSingleFile", () => {
	test("renders a table for a known file", () => {
		const text = outlineSingleFile(fixtures, fixtures, join(outlineDir, "shapes.hpp"), 2, 10);
		expect(text.split("\n")[0]).toBe("outline/shapes.hpp  (8 lines, 4 symbol(s), depth 2)");
		expect(text).toContain("    3  data    width");
	});

	test("an unknown extension says so instead of guessing", () => {
		const text = outlineSingleFile(fixtures, fixtures, join(fixtures, "data", "unsupported.txt"), 1, 10);
		expect(text).toBe("data/unsupported.txt: no outline rules for this file type; use read, or clice_query document-symbols for C/C++.");
	});

	test("an unreadable file reports the error instead of throwing", () => {
		const text = outlineSingleFile(fixtures, fixtures, join(outlineDir, "missing.ts"), 1, 10);
		expect(text).toContain("outline/missing.ts: cannot read (");
		expect(text).toContain("ENOENT");
	});

	test("a file over the doc cap is refused, not parsed", () => {
		const dir = tempDir("pi-repo-outline-big-");
		const file = join(dir, "big.ts");
		writeFileSync(file, "\n".repeat(MAX_DOC_BYTES + 1));
		expect(outlineSingleFile(dir, dir, file, 1, 10)).toBe("big.ts: larger than 256.0 KB (big.ts); read it in ranges instead.");
	});

	test("a file with no matches suggests depth 2", () => {
		const dir = tempDir("pi-repo-outline-empty-");
		const file = join(dir, "empty.ts");
		writeFileSync(file, "// nothing to outline\n");
		expect(outlineSingleFile(dir, dir, file, 1, 10)).toBe("empty.ts: no symbols matched at depth 1 (try depth 2).");
	});
});

describe("actionOutline", () => {
	test("walks a directory and summarizes each file", () => {
		const text = actionOutline(fixtures, [outlineDir], fixtures, undefined, 2, 50, walkOptions);
		const lines = text.split("\n");
		expect(lines[0]).toBe("9 file(s), 24 symbol(s) at depth 2 under outline");
		expect(lines[1]).toBe("");
		expect(lines[2]).toBe("symbols    lines  path  kinds");
		expect(text).toContain("outline/class-methods.ts  method:3 class:1");
		expect(text).toContain("outline/shapes.hpp  fn:2 type:1 data:1");
		expect(text).toContain("note: 1 file(s) ended with an unclosed scope; their outlines may be incomplete.");
	});

	test("a pattern narrows the walk", () => {
		const text = actionOutline(fixtures, [outlineDir], fixtures, "*.md", 2, 50, walkOptions);
		expect(text).toContain("1 file(s), 4 symbol(s) at depth 2");
		expect(text).not.toContain(".ts");
	});

	test("limit truncates rows and says how many are left", () => {
		const text = actionOutline(fixtures, [outlineDir], fixtures, undefined, 2, 3, walkOptions);
		expect(text).toContain("... 6 more file(s) (raise limit).");
	});

	test("a sole file root goes through the single-file renderer", () => {
		const text = actionOutline(fixtures, [join(outlineDir, "shapes.hpp")], fixtures, undefined, 1, 10, walkOptions);
		expect(text).toContain("outline/shapes.hpp  (8 lines, 2 symbol(s), depth 1)");
	});

	test("a directory with nothing outline-able says so", () => {
		const dir = tempDir("pi-repo-outline-none-");
		writeFileSync(join(dir, "notes.txt"), "x\n");
		expect(actionOutline(dir, [dir], dir, undefined, 1, 10, walkOptions)).toBe("No outline-able files under ..");
	});

	test("CURRENT BEHAVIOR: two explicit file roots are dropped by the directory walk", () => {
		// roots.length !== 1, so the walk runs on each root; readdirSync on a file fails and
		// the failure is swallowed, so a multi-file outline reports nothing at all.
		const roots = [join(outlineDir, "shapes.hpp"), join(outlineDir, "headings.md")];
		expect(actionOutline(fixtures, roots, fixtures, undefined, 1, 10, walkOptions)).toBe(
			"No outline-able files under outline/shapes.hpp, outline/headings.md.",
		);
	});
});
