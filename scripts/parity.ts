#!/usr/bin/env bun
/**
 * PARITY HARNESS — proves the 25-module split under src/ behaves identically to
 * the pre-split 2915-line single file it came from.
 *
 *   bun scripts/parity.ts                 # full matrix, table + diffs
 *   bun scripts/parity.ts --list          # list cases
 *   bun scripts/parity.ts --only grep     # run matching cases (substring on case id)
 *   bun scripts/parity.ts --summary       # table only
 *   bun scripts/parity.ts --json out.json # also write machine-readable results
 *   bun scripts/parity.ts --no-selfcheck  # skip the exec-stub contract self-check
 *
 * Both implementations are driven through an identical stub ExtensionAPI:
 *   pi.registerTool(tool)  -> captured, then tool.execute(...) is called directly
 *   pi.exec(cmd, args, o)  -> real subprocess, mirroring Pi's ExecResult contract
 *
 * Nothing in src/ or in the baseline is modified. The harness only reads them.
 */
import { spawn } from "node:child_process";
import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";

import { constants as osConstants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const REPO_ROOT = resolve(HERE, "..");
const BASELINE_FILE = join(REPO_ROOT, "test/fixtures/legacy/baseline.ts");
const MIGRATED_FILE = join(REPO_ROOT, "src/pi/index.ts");

// ---------------------------------------------------------------------------
// 1. pi.exec stub — mirrors @earendil-works/pi-coding-agent execCommand()
// ---------------------------------------------------------------------------

export interface ExecOptions {
	cwd?: string;
	signal?: AbortSignal;
	timeout?: number;
	maxBuffer?: number;
}

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
	truncated: boolean;
}

const DEFAULT_MAX_BUFFER = Math.min(256 * 1024 * 1024, bufferConstants.MAX_STRING_LENGTH);
const FORCE_KILL_DELAY_MS = 5_000;

function execOnce(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
	const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
	if (!Number.isInteger(maxBuffer) || maxBuffer < 0 || maxBuffer > bufferConstants.MAX_STRING_LENGTH) {
		throw new RangeError(`maxBuffer must be an integer between 0 and ${bufferConstants.MAX_STRING_LENGTH} bytes`);
	}

	return new Promise<ExecResult>((resolvePromise) => {
		const proc = spawn(command, args, { cwd: options.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
		let outputBytes = 0;
		let truncated = false;
		let killed = false;
		let timeoutId: ReturnType<typeof setTimeout> | undefined;
		let forceKillId: ReturnType<typeof setTimeout> | undefined;
		let settled = false;

		const killProcess = () => {
			if (killed) return;
			killed = true;
			proc.kill("SIGTERM");
			forceKillId = setTimeout(() => {
				if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			}, FORCE_KILL_DELAY_MS);
		};

		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			if (timeoutId) clearTimeout(timeoutId);
			if (forceKillId) clearTimeout(forceKillId);
			options.signal?.removeEventListener("abort", killProcess);
			if (!truncated) {
				stdout += stdoutDecoder.end();
				stderr += stderrDecoder.end();
			}
			const exitCode = code ?? (proc.signalCode ? 128 + (osConstants.signals[proc.signalCode] ?? 0) : 1);
			resolvePromise({
				stdout,
				stderr,
				code: truncated && exitCode === 0 ? 1 : exitCode,
				killed,
				truncated,
			});
		};

		const takeWithinCap = (data: Buffer): Buffer | undefined => {
			if (truncated) return undefined;
			const remaining = maxBuffer - outputBytes;
			if (data.length <= remaining) {
				outputBytes += data.length;
				return data;
			}
			truncated = true;
			proc.stdout?.destroy();
			proc.stderr?.destroy();
			killProcess();
			return remaining > 0 ? data.subarray(0, remaining) : undefined;
		};

		proc.stdout?.on("data", (data: Buffer) => {
			const chunk = takeWithinCap(data);
			if (chunk) stdout += stdoutDecoder.write(chunk);
		});
		proc.stderr?.on("data", (data: Buffer) => {
			const chunk = takeWithinCap(data);
			if (chunk) stderr += stderrDecoder.write(chunk);
		});
		proc.on("error", (error: Error) => {
			if (!stderr) stderr = error.message;
			finish(1);
		});
		proc.on("close", (code: number | null) => finish(code));

		if (options.signal) {
			if (options.signal.aborted) killProcess();
			else options.signal.addEventListener("abort", killProcess, { once: true });
		}
		if (options.timeout && options.timeout > 0) timeoutId = setTimeout(killProcess, options.timeout);
	});
}

export interface ExecRecord {
	command: string;
	args: string[];
	cwd: string | undefined;
	code: number;
	stdoutChars: number;
	stderrChars: number;
	truncated: boolean;
	killed: boolean;
	ms: number;
	fromCache: boolean;
}

/**
 * Determinism control (input side, never output side): subprocess results are
 * memoized per (command, args, cwd), so both implementations observe exactly the
 * same bytes from git/rg/fd. Some tools are order-nondeterministic on their own
 * (rg without --sort returns matches in completion order), and that noise is a
 * property of the subprocess, not of either implementation. A dropped or changed
 * exec call still shows up: a different (command, args) tuple is a cache miss and
 * is really executed, while the recorded call log is compared separately.
 */
const execCache = new Map<string, ExecResult>();
let freezeExec = true;
let cacheHits = 0;
let cacheMisses = 0;

function execKey(command: string, args: string[], cwd: string | undefined): string {
	return `${command}\u0000${args.join("\u0000")}\u0000${cwd ?? ""}`;
}

function createExec(records: ExecRecord[]) {
	return async (command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> => {
		const started = performance.now();
		const key = execKey(command, args, options.cwd);
		// Record the call synchronously so the log captures invocation order, not
		// completion order (actions issue some execs through Promise.all).
		const record: ExecRecord = {
			command,
			args,
			cwd: options.cwd,
			code: -1,
			stdoutChars: 0,
			stderrChars: 0,
			truncated: false,
			killed: false,
			ms: 0,
			fromCache: false,
		};
		records.push(record);

		let result: ExecResult;
		const cached = freezeExec ? execCache.get(key) : undefined;
		if (cached) {
			cacheHits += 1;
			result = cached;
			record.fromCache = true;
		} else {
			cacheMisses += 1;
			result = await execOnce(command, args, options);
			if (freezeExec) execCache.set(key, result);
		}
		record.code = result.code;
		record.stdoutChars = result.stdout.length;
		record.stderrChars = result.stderr.length;
		record.truncated = result.truncated;
		record.killed = result.killed;
		record.ms = Math.round(performance.now() - started);
		return result;
	};
}

// ---------------------------------------------------------------------------
// 2. ExtensionAPI stub — captures the registered tool, refuses anything else
// ---------------------------------------------------------------------------

interface ToolContent {
	type: string;
	text: string;
}

interface ToolResult {
	content: ToolContent[];
	details?: unknown;
}

interface ToolLike {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: unknown;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	): Promise<ToolResult>;
}

interface Host {
	tools: ToolLike[];
	execRecords: ExecRecord[];
	unknownMembers: string[];
}

/**
 * The stub is a Proxy: `registerTool` and `exec` are provided, every other
 * ExtensionAPI member is recorded and then throws. That turns "which API surface
 * does this extension actually touch?" into a runtime assertion instead of a
 * guess, and the assertion is identical for both implementations.
 */
function createHost(): Host {
	const tools: ToolLike[] = [];
	const execRecords: ExecRecord[] = [];
	const unknownMembers: string[] = [];
	const base = {
		registerTool(tool: ToolLike) {
			tools.push(tool);
		},
		exec: createExec(execRecords),
	};
	const pi: unknown = new Proxy(base, {
		get(target, prop, receiver) {
			if (typeof prop === "symbol" || prop in target) return Reflect.get(target, prop, receiver);
			unknownMembers.push(String(prop));
			throw new Error(`stub ExtensionAPI.${String(prop)} is not implemented by the parity harness`);
		},
	});
	// Invoking the factory is what registers the tool; both sides get the same stub.
	return { tools, execRecords, unknownMembers, pi } as Host & { pi: unknown };
}

/**
 * Execution context stub. Only `cwd` may be read; anything else is recorded and
 * throws, which proves the extensions consume no other session context.
 */
function createCtx(cwd: string): { ctx: unknown; touched: string[] } {
	const touched: string[] = [];
	const ctx: unknown = new Proxy(
		{ cwd },
		{
			get(target, prop, receiver) {
				if (typeof prop === "symbol" || prop in target) return Reflect.get(target, prop, receiver);
				touched.push(String(prop));
				throw new Error(`stub ExtensionContext.${String(prop)} is not implemented by the parity harness`);
			},
		},
	);
	return { ctx, touched };
}

// ---------------------------------------------------------------------------
// 3. Loading + invoking one implementation
// ---------------------------------------------------------------------------

type Factory = (pi: unknown) => void;

interface PreparedSide {
	label: string;
	file: string;
	factory?: Factory;
	host?: Host;
	tool?: ToolLike;
	loadError?: string;
}

async function prepareSide(label: string, file: string): Promise<PreparedSide> {
	const side: PreparedSide = { label, file };
	if (!existsSync(file)) {
		side.loadError = `missing file ${file}`;
		return side;
	}
	let mod: { default?: unknown };
	try {
		mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
	} catch (error) {
		side.loadError = `import failed: ${(error as Error).message}`;
		return side;
	}
	if (typeof mod.default !== "function") {
		side.loadError = "module has no default export function";
		return side;
	}
	side.factory = mod.default as Factory;
	const host = createHost();
	try {
		side.factory(host.pi);
	} catch (error) {
		side.loadError = `factory threw: ${(error as Error).message}`;
		return side;
	}
	side.host = host;
	side.tool = host.tools[0];
	if (!side.tool) side.loadError = "extension registered no tool";
	return side;
}

interface RunOutcome {
	ok: boolean;
	text: string;
	detailsJson: string;
	errorName?: string;
	errorMessage?: string;
	exec: ExecRecord[];
	unknownApi: string[];
	ctxTouched: string[];
	ms: number;
}

async function runCase(side: PreparedSide, repoRoot: string, params: Record<string, unknown>): Promise<RunOutcome> {
	const host = side.host as Host;
	const tool = side.tool as ToolLike;
	host.execRecords.length = 0;
	host.unknownMembers.length = 0;
	const { ctx, touched } = createCtx(repoRoot);
	const controller = new AbortController();
	const started = performance.now();
	try {
		const result = await tool.execute("parity-call", params, controller.signal, undefined, ctx);
		return {
			ok: true,
			text: result?.content?.map((entry) => entry.text).join("\n~~~\n") ?? "",
			detailsJson: stableJson(result?.details),
			exec: [...host.execRecords],
			unknownApi: [...host.unknownMembers],
			ctxTouched: [...touched],
			ms: Math.round(performance.now() - started),
		};
	} catch (error) {
		return {
			ok: false,
			text: "",
			detailsJson: "",
			errorName: error instanceof Error ? error.name : typeof error,
			errorMessage: error instanceof Error ? error.message : String(error),
			exec: [...host.execRecords],
			unknownApi: [...host.unknownMembers],
			ctxTouched: [...touched],
			ms: Math.round(performance.now() - started),
		};
	}
}

function outcomeSignature(outcome: RunOutcome): string {
	return [outcome.ok, outcome.errorName ?? "", outcome.errorMessage ?? "", outcome.text, outcome.detailsJson, execSignature(outcome.exec).join("|")].join("\u0001");
}

function stableJson(value: unknown): string {
	if (value === undefined) return "";
	return JSON.stringify(value, (_key, inner) => {
		if (inner && typeof inner === "object" && !Array.isArray(inner)) {
			const sorted: Record<string, unknown> = {};
			for (const key of Object.keys(inner as Record<string, unknown>).sort()) {
				sorted[key] = (inner as Record<string, unknown>)[key];
			}
			return sorted;
		}
		return inner;
	});
}

// ---------------------------------------------------------------------------
// 4. Comparison + diagnosis
// ---------------------------------------------------------------------------

type Verdict = "IDENTICAL" | "DIFF" | "DIFF-DETAILS" | "DIFF-ERROR" | "DIFF-EXEC" | "UNSTABLE";

interface Comparison {
	verdict: Verdict;
	firstDiffLine: number;
	baselineLines: string[];
	migratedLines: string[];
	diagnosis: string;
	execSame: boolean;
	execDiff: string[];
}

const WINDOW = 20;
const LEAD = 2;

function splitLines(text: string): string[] {
	return text === "" ? [] : text.split("\n");
}

function sameMultiset(left: string[], right: string[]): boolean {
	const a = [...left].sort();
	const b = [...right].sort();
	if (a.length !== b.length) return false;
	for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
	return true;
}

function execSignature(records: ExecRecord[]): string[] {
	return records.map((record) => `${record.command} ${record.args.join(" ")}  (cwd ${record.cwd ?? "-"})`);
}

/** Compare the subprocess call streams independently of the rendered text. */
function compareExec(baseline: ExecRecord[], migrated: ExecRecord[]): { same: boolean; diff: string[] } {
	const left = execSignature(baseline);
	const right = execSignature(migrated);
	if (left.length === right.length && left.every((line, index) => line === right[index])) {
		return { same: true, diff: [] };
	}
	const diff: string[] = [];
	const max = Math.max(left.length, right.length);
	for (let index = 0; index < max; index += 1) {
		if (left[index] === right[index]) continue;
		diff.push(`#${index + 1} baseline: ${left[index] ?? "<no call>"}`);
		diff.push(`#${index + 1} migrated: ${right[index] ?? "<no call>"}`);
		if (diff.length >= 8) break;
	}
	return { same: false, diff };
}

function compareOutcomes(baseline: RunOutcome, migrated: RunOutcome): Comparison {
	const exec = compareExec(baseline.exec, migrated.exec);

	// Thrown-vs-returned is already a behavioural difference; compare both halves.
	if (!baseline.ok || !migrated.ok) {
		const sameError =
			baseline.ok === migrated.ok &&
			baseline.errorName === migrated.errorName &&
			baseline.errorMessage === migrated.errorMessage;
		if (sameError) {
			return {
				verdict: exec.same ? "IDENTICAL" : "DIFF-EXEC",
				firstDiffLine: 0,
				baselineLines: [],
				migratedLines: exec.diff,
				diagnosis: exec.same ? "both sides threw the same error" : "same thrown error, but different subprocess calls",
				execSame: exec.same,
				execDiff: exec.diff,
			};
		}
		const left = `${baseline.ok ? "<returned normally>" : `${baseline.errorName}: ${baseline.errorMessage}`}`;
		const right = `${migrated.ok ? "<returned normally>" : `${migrated.errorName}: ${migrated.errorMessage}`}`;
		return {
			verdict: "DIFF-ERROR",
			firstDiffLine: 1,
			baselineLines: left.split("\n"),
			migratedLines: right.split("\n"),
			diagnosis: baseline.ok
				? "migrated throws where the baseline returned normally"
				: migrated.ok
					? "baseline throws where the migrated version returns normally"
					: "both throw, but with different error name/message",
			execSame: exec.same,
			execDiff: exec.diff,
		};
	}

	const baselineLines = splitLines(baseline.text);
	const migratedLines = splitLines(migrated.text);

	let firstDiffLine = -1;
	const max = Math.max(baselineLines.length, migratedLines.length);
	for (let index = 0; index < max; index += 1) {
		if (baselineLines[index] !== migratedLines[index]) {
			firstDiffLine = index;
			break;
		}
	}

	const textSame = firstDiffLine === -1;
	const detailsSame = baseline.detailsJson === migrated.detailsJson;
	if (textSame && detailsSame) {
		if (exec.same) {
			return {
				verdict: "IDENTICAL",
				firstDiffLine: 0,
				baselineLines: [],
				migratedLines: [],
				diagnosis: "byte-identical",
				execSame: true,
				execDiff: [],
			};
		}
		return {
			verdict: "DIFF-EXEC",
			firstDiffLine: 1,
			baselineLines: exec.diff.filter((line) => line.includes("baseline:")),
			migratedLines: exec.diff.filter((line) => line.includes("migrated:")),
			diagnosis: "rendered text identical, but the two sides issued different subprocess calls (dropped/renamed statement)",
			execSame: false,
			execDiff: exec.diff,
		};
	}
	if (textSame && !detailsSame) {
		return {
			verdict: "DIFF-DETAILS",
			firstDiffLine: 1,
			baselineLines: (baseline.detailsJson || "<undefined>").split("\n"),
			migratedLines: (migrated.detailsJson || "<undefined>").split("\n"),
			diagnosis: "tool output text identical, but the `details` payload differs",
			execSame: exec.same,
			execDiff: exec.diff,
		};
	}

	return {
		verdict: "DIFF",
		firstDiffLine,
		baselineLines,
		migratedLines,
		diagnosis: diagnoseText(baselineLines, migratedLines, firstDiffLine) + (exec.same ? "" : " (exec call streams also differ)"),
		execSame: exec.same,
		execDiff: exec.diff,
	};
}

function diagnoseText(baselineLines: string[], migratedLines: string[], firstDiffLine: number): string {
	if (sameMultiset(baselineLines, migratedLines)) {
		return `ordering change: same ${baselineLines.length} lines, different order (first divergence at line ${firstDiffLine + 1}) — a list/sort or insertion-order dependency crossing a module boundary`;
	}
	const shared = countCommonLines(baselineLines, migratedLines);
	const baseOnly = baselineLines.length - shared;
	const migrOnly = migratedLines.length - shared;
	if (baseOnly > 0 && migrOnly === 0) {
		return `dropped statement: baseline has ${baseOnly} line(s) with no migrated counterpart — output ends/changes at line ${firstDiffLine + 1}`;
	}
	if (migrOnly > 0 && baseOnly === 0) {
		return `added output: migrated has ${migrOnly} extra line(s) — first extra at line ${firstDiffLine + 1}`;
	}
	if (baseOnly === 0 && migrOnly === 0) {
		return `same line multiset but different multiplicity: ${baselineLines.length} vs ${migratedLines.length} lines (first divergence at line ${firstDiffLine + 1})`;
	}
	return `content change at line ${firstDiffLine + 1}: ${baseOnly} baseline-only line(s), ${migrOnly} migrated-only line(s) — likely a changed branch value or an ordering/boundary difference`;
}

/** Longest-common-subsequence line count, enough to classify add/drop/reorder. */
function countCommonLines(left: string[], right: string[]): number {
	const rows = left.length;
	const cols = right.length;
	if (rows === 0 || cols === 0) return 0;
	let previous = new Uint32Array(cols + 1);
	let current = new Uint32Array(cols + 1);
	for (let row = 1; row <= rows; row += 1) {
		const leftLine = left[row - 1];
		for (let col = 1; col <= cols; col += 1) {
			current[col] = leftLine === right[col - 1] ? previous[col - 1] + 1 : Math.max(previous[col], current[col - 1]);
		}
		const swap = previous;
		previous = current;
		current = swap;
		current.fill(0);
	}
	return previous[cols];
}

function diffWindows(comparison: Comparison): { baseline: string[]; migrated: string[] } {
	const from = Math.max(0, comparison.firstDiffLine - LEAD);
	return {
		baseline: comparison.baselineLines.slice(from, from + WINDOW + LEAD),
		migrated: comparison.migratedLines.slice(from, from + WINDOW + LEAD),
	};
}

// ---------------------------------------------------------------------------
// 5. The matrix: action x repository
// ---------------------------------------------------------------------------

interface RepoSpec {
	root: string;
	label: string;
}

const REPOS: Record<string, RepoSpec> = {
	clice: { root: "C:/Users/marco/Documents/dev/gits/clice", label: "clice" },
	"pi-repo": { root: REPO_ROOT, label: "pi-repo" },
	"dot-pi": { root: "C:/Users/marco/.pi", label: ".pi" },
	diana: { root: "C:/Users/marco/Documents/dev/iara/diana", label: "diana" },
	zwiz: { root: "C:/Users/marco/Documents/dev/zwiz", label: "zwiz" },
};

const REPO_ORDER = ["clice", "pi-repo", "dot-pi", "diana", "zwiz"];

interface ParityCase {
	id: string;
	repo: string;
	params: Record<string, unknown>;
}

let caseCounter = 0;

function c(repo: string, action: string, variant: string, params: Record<string, unknown> = {}): ParityCase {
	caseCounter += 1;
	return { id: `${action}/${variant}`, repo, params: { action, ...params } };
}

const CASES: ParityCase[] = [
	// ---- overview -----------------------------------------------------------
	c("clice", "overview", "default"),
	c("pi-repo", "overview", "default"),
	c("dot-pi", "overview", "default"),
	c("diana", "overview", "default"),
	c("pi-repo", "overview", "relativeTo-cwd", { relativeTo: "cwd" }),
	c("pi-repo", "overview", "missing-path", { path: "does/not/exist" }),

	// ---- modules ------------------------------------------------------------
	c("clice", "modules", "whole-repo"),
	c("clice", "modules", "cmake-subtree", { path: "tests/compat/project" }),
	c("pi-repo", "modules", "manifest-fallback"),
	c("dot-pi", "modules", "manifest-fallback", { path: "agent/extensions" }),
	c("diana", "modules", "cmake-root"),

	// ---- presets ------------------------------------------------------------
	c("pi-repo", "presets", "none"),
	c("clice", "presets", "none"),
	c("dot-pi", "presets", "none"),
	c("diana", "presets", "include-only"),
	c("diana", "presets", "subdir-none", { path: "cmake" }),
	c("zwiz", "presets", "full"),

	// ---- tree ---------------------------------------------------------------
	c("clice", "tree", "depth2"),
	c("pi-repo", "tree", "depth2"),
	c("dot-pi", "tree", "depth2"),
	c("diana", "tree", "depth2"),
	c("clice", "tree", "depth1-files-only", { depth: 1, includeDirs: false }),
	c("pi-repo", "tree", "limit", { depth: 2, limit: 5 }),
	c("pi-repo", "tree", "exclude", { path: "src", depth: 2, exclude: ["actions"] }),
	c("pi-repo", "tree", "includeIgnored", { depth: 1, includeIgnored: true, limit: 10 }),

	// ---- find ---------------------------------------------------------------
	c("clice", "find", "glob-cpp", { pattern: "*.cpp", limit: 25 }),
	c("pi-repo", "find", "glob-ts", { pattern: "*.ts", limit: 25 }),
	c("dot-pi", "find", "glob-json", { path: "agent", pattern: "*.json", limit: 20 }),
	c("diana", "find", "glob-cmake", { pattern: "*.cmake", limit: 20 }),
	c("pi-repo", "find", "kind-dir", { pattern: "s*", kind: "dir", limit: 20 }),
	c("pi-repo", "find", "no-match", { pattern: "*.nope" }),
	c("pi-repo", "find", "file-target", { path: "package.json" }),

	// ---- grep ---------------------------------------------------------------
	c("clice", "grep", "glob", { pattern: "clang", glob: ["*.cpp"], limit: 15 }),
	c("clice", "grep", "count", { pattern: "target", fileType: "cmake", count: true, limit: 15 }),
	c("pi-repo", "grep", "glob-count", { pattern: "export function", glob: ["*.ts"], count: true }),
	c("pi-repo", "grep", "filesWithMatches", { pattern: "relPosix", filesWithMatches: true, limit: 20 }),
	c("pi-repo", "grep", "context", { path: "src/pi", pattern: "maxBuffer", context: 2 }),
	c("pi-repo", "grep", "multiroot", { paths: ["src/pi", "src/actions"], pattern: "export function", count: true }),
	c("pi-repo", "grep", "words-ignoreCase", { path: "src", pattern: "relposix", words: true, ignoreCase: true, limit: 10 }),
	c("pi-repo", "grep", "no-match", { pattern: "zzzzzzzzzz" }),
	c("pi-repo", "grep", "missing-pattern", {}),
	c("dot-pi", "grep", "ignoreCase", { path: "agent/extensions", pattern: "registertool", ignoreCase: true }),

	// ---- outline ------------------------------------------------------------
	c("pi-repo", "outline", "ts-depth2", { path: "src/pi/index.ts" }),
	c("pi-repo", "outline", "ts-depth1", { path: "src/describe/source/outline.ts", depth: 1 }),
	c("clice", "outline", "cpp-depth1", { path: "src/analysis/report.cpp", depth: 1 }),
	c("clice", "outline", "cpp-header", { path: "modules/linux-arm64/macros.h" }),
	c("pi-repo", "outline", "directory", { path: "src/substrate" }),
	c("pi-repo", "outline", "json", { path: "tsconfig.json" }),
	c("pi-repo", "outline", "no-rules", { path: "LICENSE" }),
	c("dot-pi", "outline", "baseline-file", { path: "agent/extensions/repo/index.ts", depth: 1 }),

	// ---- usage --------------------------------------------------------------
	c("pi-repo", "usage", "names", { names: ["relPosix", "walk", "actionGrep"], limit: 10 }),
	c("pi-repo", "usage", "glob", { names: ["export"], glob: ["*.ts"], limit: 5 }),
	c("clice", "usage", "cpp", { names: ["clang", "main"], glob: ["*.cpp"], limit: 5 }),
	c("dot-pi", "usage", "multiroot", { paths: ["agent/extensions", "agent/skills"], names: ["name"] }),

	// ---- read ---------------------------------------------------------------
	c("pi-repo", "read", "range", { path: "src/pi/index.ts", start: 120, limit: 20 }),
	c("pi-repo", "read", "around", { path: "src/pi/runner.ts", around: "maxBuffer", before: 2, after: 4 }),
	c("pi-repo", "read", "around-ignoreCase", { path: "src/describe/git.ts", around: "revision", ignoreCase: true, before: 1, after: 2 }),
	c("pi-repo", "read", "multi", { paths: ["package.json", "tsconfig.json"], limit: 6 }),
	c("clice", "read", "cpp", { path: "src/analysis/report.cpp", limit: 12 }),
	c("clice", "read", "binary", { path: "docs/public/image.png" }),
	c("pi-repo", "read", "missing", { path: "nope/nope.txt" }),

	// ---- changes ------------------------------------------------------------
	c("pi-repo", "changes", "root"),
	c("clice", "changes", "root"),
	c("diana", "changes", "root"),
	c("dot-pi", "changes", "subdir", { path: "agent/extensions" }),

	// ---- diff ---------------------------------------------------------------
	c("pi-repo", "diff", "worktree", { from: "HEAD", to: ":worktree", paths: [".gitignore"] }),
	c("pi-repo", "diff", "staged", { staged: true, paths: ["README.md"] }),
	c("pi-repo", "diff", "no-diff", { from: "HEAD", to: ":worktree", paths: ["LICENSE"] }),
	c("clice", "diff", "revisions", { from: "HEAD~2", to: "HEAD", paths: ["modules/demand.cpp"] }),
	c("clice", "diff", "unstaged", { paths: ["modules/demand.cpp"] }),
	c("dot-pi", "diff", "committed", { from: "HEAD~1", to: "HEAD", paths: ["agent/extensions/repo/index.ts"] }),
	c("pi-repo", "diff", "both-path-and-paths", { path: "README.md", paths: ["README.md"] }),
	c("pi-repo", "diff", "from-without-to", { from: "HEAD", paths: ["README.md"] }),
	c("pi-repo", "diff", "no-paths", {}),

	// ---- size ---------------------------------------------------------------
	c("clice", "size", "basic", { limit: 10 }),
	c("pi-repo", "size", "lines", { limit: 8, lines: true }),
	c("dot-pi", "size", "agent", { path: "agent", limit: 8 }),
	c("diana", "size", "src-lines", { path: "src", limit: 8, lines: true }),

	// ---- data ---------------------------------------------------------------
	c("pi-repo", "data", "inventory", { pattern: "*.json", limit: 20 }),
	c("pi-repo", "data", "keys", { pattern: "*.json", keys: ["name", "version", "compilerOptions.strict", "scripts.test"] }),
	c("clice", "data", "toml", { pattern: "*.toml", limit: 20 }),
	c("diana", "data", "cmake-json", { path: "cmake", pattern: "*.json", keys: ["version", "include"] }),
	c("pi-repo", "data", "single-file", { path: "package.json" }),
	c("clice", "data", "unsupported", { pattern: "*.yaml", limit: 5 }),

	// ---- docs ---------------------------------------------------------------
	c("pi-repo", "docs", "root"),
	c("clice", "docs", "markdown", { pattern: "*.md", limit: 30 }),
	c("diana", "docs", "docs-tree", { path: "docs" }),
	c("clice", "docs", "no-match", { pattern: "*.rst" }),

	// ---- env ----------------------------------------------------------------
	c("pi-repo", "env", "default"),
	c("clice", "env", "default"),
	c("dot-pi", "env", "default"),
	c("diana", "env", "default"),
];

// ---------------------------------------------------------------------------
// 6. Report helpers
// ---------------------------------------------------------------------------

interface CaseResult {
	parityCase: ParityCase;
	baseline: RunOutcome;
	migrated: RunOutcome;
	comparison: Comparison;
	unstable: boolean;
}

function sha256(text: string): string {
	const hash = createHash("sha256");
	hash.update(text);
	return hash.digest("hex");
}

function pad(text: string, width: number): string {
	return text.length >= width ? text.slice(0, width) : text.padEnd(width);
}

function toolSurface(tool: ToolLike | undefined): string {
	if (!tool) return "<no tool>";
	return JSON.stringify({
		name: tool.name,
		label: tool.label,
		description: tool.description,
		promptSnippet: tool.promptSnippet,
		promptGuidelines: tool.promptGuidelines,
		parameters: tool.parameters,
	});
}

async function selfCheck(verbose: boolean): Promise<{ lines: string[]; ok: boolean }> {
	const lines: string[] = [];
	let ok = true;
	const note = (condition: boolean, text: string) => {
		if (!condition) ok = false;
		lines.push(`  ${condition ? "ok  " : "FAIL"} ${text}`);
	};

	const version = await execOnce("git", ["--version"], { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
	note(version.code === 0 && /^git version/.test(version.stdout) && !version.killed && !version.truncated,
		`spawn: git --version -> code=${version.code} killed=${version.killed} truncated=${version.truncated}`);

	const enoent = await execOnce("definitely-not-a-real-binary-xyz", [], { timeout: 5_000 });
	note(enoent.code === 1 && enoent.stderr.length > 0 && !enoent.truncated,
		`spawn error: unknown binary -> code=${enoent.code} stderr=${JSON.stringify(enoent.stderr.slice(0, 48))}`);

	const capped = await execOnce("git", ["--version"], { timeout: 15_000, maxBuffer: 4 });
	note(capped.truncated && capped.killed && capped.code !== 0,
		`maxBuffer=4 -> truncated=${capped.truncated} killed=${capped.killed} code=${capped.code}`);

	const timedOut = await execOnce(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], { timeout: 250 });
	note(timedOut.killed && timedOut.code !== 0,
		`timeout=250ms -> killed=${timedOut.killed} code=${timedOut.code}`);

	// Optional: prove the stub matches Pi's own execCommand byte-for-byte.
	try {
		const execModule = await import(pathToFileURL(join(REPO_ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/core/exec.js")).href);
		const realExec = (execModule as { execCommand: (c: string, a: string[], cwd: string, o?: ExecOptions) => Promise<ExecResult> }).execCommand;
		for (const [command, args] of [["git", ["--version"]], ["rg", ["--version"]]] as const) {
			const ours = await execOnce(command, [...args], { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
			const theirs = await realExec(command, [...args], process.cwd(), { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
			const same = ours.stdout === theirs.stdout && ours.stderr === theirs.stderr && ours.code === theirs.code
				&& ours.killed === theirs.killed && ours.truncated === theirs.truncated;
			note(same, `pi parity: ${command} ${args.join(" ")} matches @earendil-works execCommand (${theirs.stdout.split("\n")[0]})`);
		}
	} catch (error) {
		lines.push(`  skip Pi's own execCommand is not deep-importable here (${(error as Error).message.slice(0, 80)})`);
	}

	if (verbose) for (const line of lines) console.log(line);
	return { lines, ok };
}

// ---------------------------------------------------------------------------
// 7. main
// ---------------------------------------------------------------------------

interface Options {
	only?: string;
	list: boolean;
	summary: boolean;
	jsonPath?: string;
	show: boolean;
	selfcheck: boolean;
	retry: boolean;
	freeze: boolean;
}

function parseOptions(argv: string[]): Options {
	const options: Options = { list: false, summary: false, show: false, selfcheck: true, retry: true, freeze: true };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--list") options.list = true;
		else if (arg === "--summary") options.summary = true;
		else if (arg === "--show") options.show = true;
		else if (arg === "--no-selfcheck") options.selfcheck = false;
		else if (arg === "--no-retry") options.retry = false;
		else if (arg === "--no-freeze-exec") options.freeze = false;
		else if (arg === "--only") options.only = argv[++index];
		else if (arg === "--json") options.jsonPath = argv[++index];
		else if (arg === "--help" || arg === "-h") options.list = true;
		else throw new Error(`unknown argument: ${arg}`);
	}
	return options;
}

async function main(): Promise<number> {
	const options = parseOptions(process.argv.slice(2));
	freezeExec = options.freeze;

	if (options.list) {
		for (const parityCase of CASES) {
			console.log(`${pad(`${parityCase.params.action}/${String(parityCase.id).split("/")[1]}`, 40)} ${parityCase.repo}  ${JSON.stringify(parityCase.params)}`);
		}
		return 0;
	}

	const selected = options.only
		? CASES.filter((parityCase) => parityCase.id.includes(options.only as string) || parityCase.repo.includes(options.only as string))
		: CASES;
	if (selected.length === 0) {
		console.error(`no cases matched --only ${options.only}`);
		return 2;
	}

	console.log("repo-tool parity harness");
	console.log("========================");
	for (const [label, file] of [["baseline", BASELINE_FILE], ["migrated", MIGRATED_FILE]] as const) {
		const bytes = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
		console.log(
			`${pad(label, 9)} ${file}\n${pad("", 9)} ${bytes.length} bytes, ${bytes.toString("utf8").split("\n").length} lines, sha256 ${sha256(bytes.toString("utf8"))}`,
		);
	}

	const baseline = await prepareSide("baseline", BASELINE_FILE);
	const migrated = await prepareSide("migrated", MIGRATED_FILE);
	if (baseline.loadError || migrated.loadError) {
		console.error(`\nload failure: baseline=${baseline.loadError ?? "ok"} migrated=${migrated.loadError ?? "ok"}`);
		return 1;
	}
	console.log(`\nregistered tool: name=${JSON.stringify(baseline.tool?.name)} (both sides register exactly 1 tool)`);

	if (options.selfcheck) {
		console.log("\n[1] exec stub self-check");
		const check = await selfCheck(true);
		if (!check.ok) console.log("  note: stub self-check reported a mismatch; results are still comparable because both sides share the stub");
	}

	const baselineSurface = toolSurface(baseline.tool);
	const migratedSurface = toolSurface(migrated.tool);
	const surfaceSame = baselineSurface === migratedSurface;
	console.log("\n[2] tool registration surface (name, label, description, promptSnippet, promptGuidelines, typebox parameters)");
	console.log(
		surfaceSame
			? `  IDENTICAL  ${Buffer.byteLength(baselineSurface)} bytes, sha256 ${sha256(baselineSurface)}`
			: `  DIFF  baseline sha256 ${sha256(baselineSurface)} vs migrated sha256 ${sha256(migratedSurface)}`,
	);
	if (!surfaceSame) {
		const typeboxOnly = JSON.stringify(JSON.parse(baselineSurface).parameters) === JSON.stringify(JSON.parse(migratedSurface).parameters);
		const metadata = JSON.stringify({ ...JSON.parse(baselineSurface), parameters: null });
		const metadataOther = JSON.stringify({ ...JSON.parse(migratedSurface), parameters: null });
		console.log(`    parameters schema identical: ${typeboxOnly}`);
		console.log(`    other metadata identical: ${metadata === metadataOther}`);
	}

	const results: CaseResult[] = [];
	const startedAll = performance.now();
	for (const parityCase of selected) {
		const repo = REPOS[parityCase.repo];
		if (!repo) throw new Error(`unknown repo ${parityCase.repo}`);
		if (!existsSync(repo.root)) {
			console.log(`  SKIP ${pad(parityCase.id, 34)} ${parityCase.repo}  (missing repo root ${repo.root})`);
			continue;
		}
		// Always run the baseline immediately before the migrated version so a live
		// working tree cannot drift between the two observations of the same state.
		const baseRun = await runCase(baseline, repo.root, parityCase.params);
		const migrRun = await runCase(migrated, repo.root, parityCase.params);
		let comparison = compareOutcomes(baseRun, migrRun);
		let unstable = false;

		if (options.retry && comparison.verdict !== "IDENTICAL") {
			// Re-run each side on its own. A case whose own output is not reproducible
			// cannot be judged from one sample, and must not be reported as a code diff.
			const baseAgain = await runCase(baseline, repo.root, parityCase.params);
			const migrAgain = await runCase(migrated, repo.root, parityCase.params);
			const baseStable = outcomeSignature(baseRun) === outcomeSignature(baseAgain);
			const migrStable = outcomeSignature(migrRun) === outcomeSignature(migrAgain);
			if (!baseStable || !migrStable) {
				unstable = true;
				const who = [!baseStable ? "baseline" : "", !migrStable ? "migrated" : ""].filter(Boolean).join(" and ");
				comparison = {
					...comparison,
					verdict: "UNSTABLE",
					diagnosis: `${who} does not reproduce its own output across two runs of identical code — nondeterministic environment (subprocess ordering), not a parity break`,
				};
			}
		}

		results.push({ parityCase, baseline: baseRun, migrated: migrRun, comparison, unstable });
	}

	const elapsed = Math.round(performance.now() - startedAll);

	// ---- table ------------------------------------------------------------
	const actions = [...new Set(selected.map((parityCase) => String(parityCase.params.action)))];
	const reposUsed = REPO_ORDER.filter((key) => selected.some((parityCase) => parityCase.repo === key));
	const actionWidth = Math.max(6, ...actions.map((action) => action.length)) + 2;
	const colWidth = 13;

	console.log("\n[3] action x repository");
	console.log(`${pad("action", actionWidth)}${reposUsed.map((repo) => pad(repo, colWidth)).join("")}`);
	console.log(`${"-".repeat(actionWidth)}${reposUsed.map(() => "-".repeat(colWidth)).join("")}`);
	let diffCount = 0;
	for (const action of actions) {
		let row = pad(action, actionWidth);
		for (const repo of reposUsed) {
			const cellResults = results.filter(
				(result) => result.parityCase.params.action === action && result.parityCase.repo === repo,
			);
			if (cellResults.length === 0) {
				row += pad("-", colWidth);
				continue;
			}
			const bad = cellResults.filter((result) => result.comparison.verdict !== "IDENTICAL");
			if (bad.length === 0) row += pad("IDENTICAL", colWidth);
			else if (bad.every((entry) => entry.comparison.verdict === "UNSTABLE")) row += pad("UNSTABLE", colWidth);
			else if (bad.length === cellResults.length) row += pad("DIFF", colWidth);
			else row += pad(`DIFF ${bad.length}/${cellResults.length}`, colWidth);
		}
		console.log(row);
	}

	// ---- case detail ------------------------------------------------------
	if (!options.summary) {
		console.log("\n[4] case detail");
		for (const result of results) {
			const { parityCase, comparison } = result;
			const label = `${pad(parityCase.id, 36)} ${pad(parityCase.repo, 8)}`;
			const timing = `base ${result.baseline.ms}ms / migrated ${result.migrated.ms}ms, ${result.baseline.exec.length}/${result.migrated.exec.length} exec calls`;
			const marker = comparison.verdict === "IDENTICAL" ? "ok  " : comparison.verdict.toLowerCase();
			console.log(`  ${pad(marker, 12)} ${label} ${timing}`);
			if (!options.show) continue;
			const sample = result.baseline.text.split("\n").slice(0, 24);
			console.log(`      --- baseline output (first ${sample.length} of ${result.baseline.text.split("\n").length} lines) ---`);
			for (const line of sample) console.log(`      | ${line}`);
		}
	}

	// ---- diffs ------------------------------------------------------------
	console.log("\n[5] differences");
	for (const result of results) {
		const { parityCase, comparison } = result;
		if (comparison.verdict === "IDENTICAL") continue;
		diffCount += 1;
		const windows = diffWindows(comparison);
		console.log(`\n  ${comparison.verdict}  ${parityCase.id} @ ${parityCase.repo}`);
		console.log(`    params: ${JSON.stringify(parityCase.params)}`);
		console.log(`    diagnosis: ${comparison.diagnosis}`);
		console.log(`    first divergence at line ${comparison.firstDiffLine + 1} (showing up to ${WINDOW} lines from each side)`);
		console.log("    --- baseline ---");
		for (const line of windows.baseline) console.log(`    - ${line}`);
		console.log("    --- migrated ---");
		for (const line of windows.migrated) console.log(`    + ${line}`);
	}
	if (diffCount === 0) console.log("  none — every case is byte-identical.");

	const identical = results.filter((result) => result.comparison.verdict === "IDENTICAL").length;
	const unstable = results.filter((result) => result.unstable).length;
	const skipped = CASES.length - selected.length;
	console.log("\ntotals");
	console.log(`  cases:      ${results.length}${options.only ? ` (filtered: ${skipped} not selected)` : ""}`);
	console.log(`  identical:  ${identical}`);
	console.log(`  differing:  ${diffCount}`);
	console.log(`  unstable:   ${unstable}`);
	console.log(`  exec calls: ${cacheMisses} executed, ${cacheHits} replayed from the freeze cache`);
	console.log(`  elapsed:    ${elapsed}ms`);
	console.log("  normalization: NONE — every result string is compared byte-for-byte, character for character.");
	console.log(
		options.freeze
			? "  determinism control: subprocess output frozen per (command,args,cwd); both sides see identical git/rg/fd bytes. --no-freeze-exec disables it."
			: "  determinism control: DISABLED (--no-freeze-exec): raw subprocess streams, so order-nondeterministic tools can differ run to run.",
	);
	console.log(`  verdict:    ${diffCount === 0 && surfaceSame ? "PARITY CONFIRMED" : "PARITY BROKEN"}`);

	if (options.jsonPath) {
		const payload = {
			generatedAt: new Date().toISOString(),
			baseline: { file: BASELINE_FILE, sha256: sha256(readFileSync(BASELINE_FILE, "utf8")) },
			migrated: { file: MIGRATED_FILE, toolSurfaceSha256: sha256(migratedSurface) },
			surfaceSame,
			normalization: [],
			cases: results.map((result) => ({
				id: result.parityCase.id,
				repo: result.parityCase.repo,
				params: result.parityCase.params,
				verdict: result.comparison.verdict,
				unstable: result.unstable,
				diagnosis: result.comparison.diagnosis,
				firstDiffLine: result.comparison.firstDiffLine + 1,
				baselineMs: result.baseline.ms,
				migratedMs: result.migrated.ms,
				baselineExec: result.baseline.exec.length,
				migratedExec: result.migrated.exec.length,
				textSha256: sha256(result.baseline.text),
				migratedTextSha256: sha256(result.migrated.text),
			})),
		};
		await writeFile(options.jsonPath, JSON.stringify(payload, null, "\t"), "utf8");
		console.log(`  json:       ${options.jsonPath}`);
	}

	return diffCount === 0 && surfaceSame ? 0 : 1;
}

function unstableCell(bad: CaseResult[]): boolean {
	return bad.every((result) => result.unstable);
}

main()
	.then((code) => process.exit(code))
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
