import { afterAll, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

import { BINARY_SNIFF_BYTES, MAX_OUTPUT_CHARS } from "../../src/constants.ts";
import {
	baseNote,
	computeBase,
	fdSkipArgs,
	formatBytes,
	globToRegExp,
	isBinaryBuffer,
	isDirectoryPath,
	isInsidePath,
	normalizePath,
	pathKey,
	rebaseOutput,
	relPosix,
	rgSkipArgs,
	toPosix,
	truncate,
} from "../../src/substrate/paths.ts";

const cwd = process.cwd();
const foldsCase = process.platform === "win32" || process.platform === "darwin";

const GUIDE = "Narrow the query: pass path, pattern, exclude, or a lower limit.";
const lineCut = (lines: number, chars: number) =>
	`... output truncated: ${lines} lines, ${chars} chars omitted. ${GUIDE}`;
const midLineCut = (lines: number, chars: number) =>
	`... output truncated (one long line, cut mid-line): ${lines} lines, ${chars} chars omitted. ${GUIDE}`;

const tempRoots: string[] = [];

function makeTempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "pi-repo-paths-"));
	tempRoots.push(root);
	return root;
}

afterAll(() => {
	for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

describe("toPosix", () => {
	test("converts Windows separators to forward slashes", () => {
		expect(toPosix("a\\b\\c")).toBe("a/b/c");
		expect(toPosix("C:\\repo\\src\\index.ts")).toBe("C:/repo/src/index.ts");
	});

	test("leaves posix paths untouched", () => {
		expect(toPosix("src/substrate/paths.ts")).toBe("src/substrate/paths.ts");
		expect(toPosix("")).toBe("");
	});

	test("converts mixed separators", () => {
		expect(toPosix("a\\b/c\\d")).toBe("a/b/c/d");
	});

	test("is a plain substitution: it keeps duplicate slashes and dot segments", () => {
		expect(toPosix("a//b/./c")).toBe("a//b/./c");
		expect(toPosix(".\\src\\..\\lib")).toBe("./src/../lib");
	});

	test("turns a UNC prefix into a leading double slash", () => {
		expect(toPosix("\\\\server\\share\\x")).toBe("//server/share/x");
	});
});

describe("normalizePath", () => {
	test("falls back to the cwd when no input is given", () => {
		expect(normalizePath(cwd)).toBe(cwd);
		expect(normalizePath(cwd, "")).toBe(cwd);
		expect(normalizePath(cwd, "   ")).toBe(cwd);
		expect(normalizePath(cwd, "\t\n")).toBe(cwd);
	});

	test("resolves relative input against the cwd", () => {
		expect(normalizePath(cwd, "src/substrate")).toBe(resolve(cwd, "src/substrate"));
		expect(normalizePath(cwd, "src/../lib")).toBe(resolve(cwd, "lib"));
		expect(normalizePath(cwd, ".")).toBe(cwd);
	});

	test("strips one leading @ (the paste-friendly reference marker)", () => {
		expect(normalizePath(cwd, "@src/index.ts")).toBe(resolve(cwd, "src/index.ts"));
		expect(normalizePath(cwd, "@")).toBe(cwd);
	});

	test("strips only one @, so @@x becomes a literal @x path", () => {
		expect(normalizePath(cwd, "@@x")).toBe(resolve(cwd, "@x"));
	});

	test("returns absolute input verbatim, without normalizing it", () => {
		const root = parse(cwd).root;
		const messy = `${root}foo${sep}..${sep}bar`;
		expect(isAbsolute(messy)).toBe(true);
		expect(normalizePath(cwd, messy)).toBe(messy);
	});

	test("trims only to detect blank input; inner whitespace is kept", () => {
		expect(normalizePath(cwd, "  src  ")).toBe(resolve(cwd, "  src  "));
	});
});

describe("relPosix", () => {
	test("returns '.' for the same path", () => {
		expect(relPosix(cwd, cwd)).toBe(".");
	});

	test("returns a posix-joined relative path for descendants", () => {
		const rel = relPosix(cwd, join(cwd, "src", "substrate", "paths.ts"));
		expect(rel).toBe("src/substrate/paths.ts");
		expect(rel).not.toContain("\\");
	});

	test("supports parents and siblings", () => {
		expect(relPosix(cwd, resolve(cwd, ".."))).toBe("..");
		expect(relPosix(cwd, resolve(cwd, "..", "sibling"))).toBe("../sibling");
		expect(relPosix(cwd, resolve(cwd, "..", ".."))).toBe("../..");
	});

	test("collapses dot segments produced by the platform join", () => {
		expect(relPosix(cwd, join(cwd, "a", ".", "b"))).toBe("a/b");
		expect(relPosix(cwd, join(cwd, "a", "b", "..", "c"))).toBe("a/c");
	});
});

describe("pathKey", () => {
	test("normalizes separators to posix", () => {
		expect(pathKey("a\\b")).toBe("a/b");
		expect(pathKey("a/b")).toBe("a/b");
	});

	test("folds case only on win32/darwin", () => {
		expect(pathKey("C:/Repo/SRC/File.TS")).toBe(
			foldsCase ? "c:/repo/src/file.ts" : "C:/Repo/SRC/File.TS",
		);
	});

	test("is idempotent", () => {
		const key = pathKey("Some\\Mixed/Path.TS");
		expect(pathKey(key)).toBe(key);
	});
});

describe("isInsidePath", () => {
	test("accepts the base itself", () => {
		expect(isInsidePath(cwd, cwd)).toBe(true);
		expect(isInsidePath(`${cwd}${sep}`, cwd)).toBe(true);
	});

	test("accepts descendants at any depth", () => {
		expect(isInsidePath(cwd, join(cwd, "src"))).toBe(true);
		expect(isInsidePath(cwd, join(cwd, "src", "substrate", "paths.ts"))).toBe(true);
		expect(isInsidePath(cwd, `${cwd}/src`)).toBe(true);
	});

	test("strips trailing slashes from the base", () => {
		expect(isInsidePath("C:/repo/", "C:/repo")).toBe(true);
		expect(isInsidePath("C:/repo/", "C:/repo/src")).toBe(true);
		expect(isInsidePath("/a/b///", "/a/b/c")).toBe(true);
	});

	test("rejects siblings that merely share a prefix", () => {
		expect(isInsidePath("/a/b", "/a/bc/d")).toBe(false);
		expect(isInsidePath("/a/b", "/a/b2")).toBe(false);
		expect(isInsidePath(cwd, `${cwd}-copy`)).toBe(false);
	});

	test("rejects parents", () => {
		expect(isInsidePath(join(cwd, "src"), cwd)).toBe(false);
		expect(isInsidePath("/a/b/c", "/a/b")).toBe(false);
	});

	test("uses the platform's case rules", () => {
		expect(isInsidePath("C:/Repo", "c:/repo/src")).toBe(foldsCase);
	});
});

describe("isDirectoryPath", () => {
	test("is true for an existing directory", () => {
		expect(isDirectoryPath(makeTempRoot())).toBe(true);
	});

	test("is false for a regular file", () => {
		const root = makeTempRoot();
		const file = join(root, "file.txt");
		writeFileSync(file, "x", "utf8");
		expect(isDirectoryPath(file)).toBe(false);
	});

	test("is false for a missing path", () => {
		expect(isDirectoryPath(join(makeTempRoot(), "nope"))).toBe(false);
	});
});

describe("computeBase", () => {
	test("relativeTo 'cwd' always returns the cwd", () => {
		const root = makeTempRoot();
		const dir = join(root, "lib");
		mkdirSync(dir);
		expect(computeBase(root, dir, "cwd")).toBe(root);
		expect(computeBase(root, join(root, "missing"), "cwd")).toBe(root);
	});

	test("relativeTo 'path' returns an existing directory target verbatim", () => {
		const root = makeTempRoot();
		const dir = join(root, "lib");
		mkdirSync(dir);
		expect(computeBase(root, dir, "path")).toBe(dir);
	});

	test("relativeTo 'path' falls back to the cwd for a file target", () => {
		const root = makeTempRoot();
		const file = join(root, "file.txt");
		writeFileSync(file, "x", "utf8");
		expect(computeBase(root, file, "path")).toBe(root);
	});

	test("relativeTo 'path' falls back to the cwd for a missing target", () => {
		const root = makeTempRoot();
		expect(computeBase(root, join(root, "nope"), "path")).toBe(root);
	});
});

describe("baseNote", () => {
	test("is empty when display paths are cwd-relative", () => {
		expect(baseNote(cwd, cwd)).toBe("");
		expect(baseNote(cwd, `${cwd}${sep}`)).toBe("");
	});

	test("names the base in posix form when it differs from the cwd", () => {
		expect(baseNote(cwd, join(cwd, "lib"))).toBe(" (paths relative to lib)");
		expect(baseNote(cwd, join(cwd, "src", "substrate"))).toBe(" (paths relative to src/substrate)");
	});

	test("handles bases above the cwd", () => {
		expect(baseNote(cwd, resolve(cwd, ".."))).toBe(" (paths relative to ..)");
		expect(baseNote(cwd, resolve(cwd, "..", ".."))).toBe(" (paths relative to ../..)");
	});
});

describe("rebaseOutput", () => {
	const root = "/work/app";
	const lib = "/work/app/lib";

	test("re-bases a cwd-relative print onto the display base", () => {
		expect(rebaseOutput(lib, root, "lib/util.ts")).toBe("util.ts");
		expect(rebaseOutput(root, root, "src/x.ts")).toBe("src/x.ts");
		expect(rebaseOutput(lib, root, "src/x.ts")).toBe("../src/x.ts");
	});

	test("strips a leading ./", () => {
		expect(rebaseOutput(lib, root, "./lib/a.ts")).toBe("a.ts");
		expect(rebaseOutput(root, root, "./a.ts")).toBe("a.ts");
	});

	test("keeps the trailing separator that marks a directory", () => {
		expect(rebaseOutput(lib, root, "lib/sub/")).toBe("sub/");
		expect(rebaseOutput(root, root, "lib/sub/")).toBe("lib/sub/");
	});

	test("does not append a separator when the result is '.'", () => {
		expect(rebaseOutput(lib, root, "lib")).toBe(".");
		expect(rebaseOutput(lib, root, `${lib}/`)).toBe(".");
	});

	test("treats an empty print as the cwd", () => {
		expect(rebaseOutput(lib, root, "")).toBe("..");
		expect(rebaseOutput(root, root, "")).toBe(".");
	});

	test("accepts already-absolute prints", () => {
		expect(rebaseOutput(lib, root, join(lib, "x.ts"))).toBe("x.ts");
	});

	test("normalizes backslash prints produced on Windows", () => {
		const printed = "lib\\a\\b.ts";
		if (process.platform === "win32") {
			expect(rebaseOutput(join("C:\\work\\app", "lib"), "C:\\work\\app", printed)).toBe("a/b.ts");
		} else {
			// On posix a backslash is a literal filename character, not a separator.
			expect(rebaseOutput(lib, root, printed)).toBe("../lib/a/b.ts");
		}
	});
});

describe("truncate", () => {
	test("returns text that fits unchanged", () => {
		expect(truncate("short", 10)).toBe("short");
		expect(truncate("exactly-10", 10)).toBe("exactly-10");
		expect(truncate("", 10)).toBe("");
	});

	test("returns text at exactly the default cap unchanged", () => {
		const text = "a".repeat(MAX_OUTPUT_CHARS);
		expect(truncate(text)).toBe(text);
	});

	test("applies the default cap when no limit is passed", () => {
		const text = "a".repeat(MAX_OUTPUT_CHARS + 1);
		expect(truncate(text)).toBe(`${"a".repeat(MAX_OUTPUT_CHARS)}\n${midLineCut(0, 1)}`);
	});

	test("cuts on a line boundary when a newline sits past 60% of the limit", () => {
		// "aaaa\nbbbb\ncccc\n" with limit 10: the last newline at or before index 10 is index 9.
		expect(truncate("aaaa\nbbbb\ncccc\n", 10)).toBe(`aaaa\nbbbb\n${lineCut(2, 6)}`);
	});

	test("treats the 60% boundary as strict", () => {
		// limit 10 -> threshold 6; a newline at index 7 qualifies, index 6 does not.
		expect(truncate("aaaaaaa\nbbbb", 10)).toBe(`aaaaaaa\n${lineCut(1, 5)}`);
		expect(truncate("aaaaaa\nbbbb", 10)).toBe(`aaaaaa\nbbb\n${midLineCut(0, 1)}`);
	});

	test("falls back to a mid-line cut when there is no newline", () => {
		expect(truncate("x".repeat(11), 10)).toBe(`xxxxxxxxxx\n${midLineCut(0, 1)}`);
	});

	test("counts the cap in UTF-16 code units, not graphemes", () => {
		expect(truncate("\u{1F600}\u{1F600}", 2)).toBe(`\u{1F600}\n${midLineCut(0, 2)}`);
	});

	test("handles a limit of 0", () => {
		expect(truncate("abc", 0)).toBe(`\n${midLineCut(0, 3)}`);
	});

	test("reports the omitted line and character counts for large multiline text", () => {
		const text = Array.from({ length: 4000 }, (_, index) => `line ${index}`).join("\n");
		expect(text.length).toBeGreaterThan(MAX_OUTPUT_CHARS);
		const result = truncate(text);
		const kept = result.split("\n... output truncated: ")[0] ?? "";

		expect(result).not.toContain("cut mid-line");
		expect(result.endsWith(GUIDE)).toBe(true);
		expect(text.startsWith(kept)).toBe(true);
		expect(kept.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);

		const match = /: (\d+) lines, (\d+) chars omitted\./.exec(result);
		expect(match).not.toBeNull();
		const omitted = text.slice(kept.length);
		expect(Number(match?.[1])).toBe(omitted.split("\n").length - 1);
		expect(Number(match?.[2])).toBe(omitted.length);
	});
});

describe("formatBytes", () => {
	test("prints raw bytes without a decimal below 1 KB", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(1)).toBe("1 B");
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(1000)).toBe("1000 B");
		expect(formatBytes(1023)).toBe("1023 B");
	});

	test("switches to binary units at 1024", () => {
		expect(formatBytes(1024)).toBe("1.0 KB");
		expect(formatBytes(1536)).toBe("1.5 KB");
		expect(formatBytes(1280)).toBe("1.3 KB");
		expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
		expect(formatBytes(1024 ** 3)).toBe("1.0 GB");
		expect(formatBytes(1024 ** 4)).toBe("1.0 TB");
	});

	test("stops at TB and keeps scaling the number", () => {
		expect(formatBytes(1024 ** 5)).toBe("1024.0 TB");
	});

	test("leaves negatives in bytes", () => {
		expect(formatBytes(-5)).toBe("-5 B");
	});
});

describe("isBinaryBuffer", () => {
	test("detects a NUL byte", () => {
		expect(isBinaryBuffer(Buffer.from("hi\u0000there", "utf8"))).toBe(true);
		expect(isBinaryBuffer(Buffer.from([0]))).toBe(true);
	});

	test("treats text buffers as non-binary", () => {
		expect(isBinaryBuffer(Buffer.from("plain utf8 text\n", "utf8"))).toBe(false);
		expect(isBinaryBuffer(Buffer.alloc(0))).toBe(false);
	});

	test("only sniffs the first BINARY_SNIFF_BYTES", () => {
		const late = Buffer.alloc(BINARY_SNIFF_BYTES + 16, 0x61);
		late[late.length - 1] = 0;
		expect(isBinaryBuffer(late)).toBe(false);

		const early = Buffer.alloc(BINARY_SNIFF_BYTES + 16, 0x61);
		early[BINARY_SNIFF_BYTES - 1] = 0;
		expect(isBinaryBuffer(early)).toBe(true);
	});
});

describe("globToRegExp", () => {
	test("anchors the pattern and is case-insensitive", () => {
		expect(globToRegExp("*.ts").flags).toContain("i");
		expect(globToRegExp("*.ts").test("x.ts")).toBe(true);
		expect(globToRegExp("*.TS").test("x.ts")).toBe(true);
		expect(globToRegExp("*.ts").test("x.tsx")).toBe(false);
		expect(globToRegExp("a.ts").test("xa.ts")).toBe(false);
	});

	test("a single * does not cross directory separators", () => {
		expect(globToRegExp("*.ts").test("src/x.ts")).toBe(false);
		expect(globToRegExp("src/*.ts").test("src/x.ts")).toBe(true);
		expect(globToRegExp("src/*.ts").test("src/deep/x.ts")).toBe(false);
	});

	test("** crosses directory separators", () => {
		expect(globToRegExp("**/*.ts").test("x.ts")).toBe(true);
		expect(globToRegExp("**/*.ts").test("src/x.ts")).toBe(true);
		expect(globToRegExp("**/*.ts").test("src/deep/x.ts")).toBe(true);
		expect(globToRegExp("**/*.ts").test("src/x.tsx")).toBe(false);
		expect(globToRegExp("**").test("a/b/c")).toBe(true);
		expect(globToRegExp("src/**").test("src/")).toBe(true);
		expect(globToRegExp("src/**").test("src/a/b")).toBe(true);
	});

	test("a/**/b allows zero or more intermediate directories", () => {
		expect(globToRegExp("a/**/b").test("a/b")).toBe(true);
		expect(globToRegExp("a/**/b").test("a/x/b")).toBe(true);
		expect(globToRegExp("a/**/b").test("a/x/y/b")).toBe(true);
	});

	test("matches ** without a following slash greedily", () => {
		// Current behavior: "**/" compiles to ".*" plus the literal remainder, so
		// "**/x.ts" also matches "notx.ts". Documented so a future rewrite is noticed.
		expect(globToRegExp("**/x.ts").test("deep/x.ts")).toBe(true);
		expect(globToRegExp("**/x.ts").test("notx.ts")).toBe(true);
	});

	test("? is exactly one non-separator character", () => {
		expect(globToRegExp("a?c").test("abc")).toBe(true);
		expect(globToRegExp("a?c").test("ac")).toBe(false);
		expect(globToRegExp("a?c").test("abbc")).toBe(false);
		expect(globToRegExp("a?c").test("a/c")).toBe(false);
		expect(globToRegExp("??.ts").test("ab.ts")).toBe(true);
	});

	test("escapes regex metacharacters in literals", () => {
		expect(globToRegExp("*.md").test("README.md")).toBe(true);
		expect(globToRegExp("README.md").test("READMExmd")).toBe(false);

		const literal = "a.b+c(d)[e]{f}|g^h$i\\j";
		const matcher = globToRegExp(literal);
		expect(matcher.test(literal)).toBe(true);
		expect(matcher.test("a.b+c(d)[e]{f}|g^h$i\\k")).toBe(false);
	});

	test("treats a trailing slash literally instead of as directory-only", () => {
		// Callers pass rel paths without trailing slashes, so "docs/" matches only
		// the exact string "docs/"; use "docs" or "docs/**" to target a directory.
		expect(globToRegExp("docs/").test("docs/")).toBe(true);
		expect(globToRegExp("docs/").test("docs")).toBe(false);
		expect(globToRegExp("docs/").test("docs/x")).toBe(false);
		expect(globToRegExp("docs/**").test("docs/x")).toBe(true);
	});

	test("treats a leading ! literally, not as negation", () => {
		expect(globToRegExp("!keep.ts").test("!keep.ts")).toBe(true);
		expect(globToRegExp("!keep.ts").test("keep.ts")).toBe(false);
	});

	test("an empty glob matches only the empty string", () => {
		expect(globToRegExp("").test("")).toBe(true);
		expect(globToRegExp("").test("x")).toBe(false);
	});
});

describe("rgSkipArgs", () => {
	test("excludes every skip dir at the root and at depth", () => {
		const args = rgSkipArgs(false);
		for (const dir of [".git", "node_modules", "dist"]) {
			expect(args).toContain(`!${dir}/**`);
			expect(args).toContain(`!**/${dir}/**`);
		}
		expect(args).not.toContain("--no-ignore");
	});

	test("adds --no-ignore but still hides repository metadata", () => {
		const args = rgSkipArgs(true);
		expect(args).toContain("--no-ignore");
		expect(args).toContain("!.git/**");
		expect(args).toContain("!**/.git/**");
		expect(args).not.toContain("!node_modules/**");
	});
});

describe("fdSkipArgs", () => {
	test("excludes skip dirs by bare name", () => {
		const args = fdSkipArgs(false);
		expect(args).toContain(".git");
		expect(args).toContain("node_modules");
		expect(args).toContain("dist");
	});

	test("keeps only always-skip dirs when ignored files are included", () => {
		const args = fdSkipArgs(true);
		expect(args).toContain(".git");
		expect(args).not.toContain("node_modules");
	});
});