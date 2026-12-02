import { readFileSync } from "node:fs";

import { MAX_UNTRACKED_SNIFF_BYTES } from "../constants.ts";
import { isBinaryBuffer } from "../substrate/paths.ts";

import type { RunBinary } from "../substrate/paths.ts";


// ---------------------------------------------------------------------------
// git state
// ---------------------------------------------------------------------------

export async function gitState(run: RunBinary, root: string, changed?: number): Promise<string[]> {
	const branch = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], root);
	if (!branch.ok) {
		const inside = await run("git", ["rev-parse", "--is-inside-work-tree"], root);
		return inside.ok && inside.text.trim() === "true" ? ["git: (no commits yet)"] : [];
	}

	const parts: string[] = [];
	const [status, head, tracking] = await Promise.all([
		// Skip the status scan when changes already collected it; never refresh the index.
		changed === undefined ? run("git", ["--no-optional-locks", "status", "--porcelain"], root) : undefined,
		run("git", ["log", "-1", "--format=%h %s"], root),
		run("git", ["rev-list", "--left-right", "--count", "@{u}...HEAD"], root),
	]);
	if (status?.ok) changed = status.text.split(/\r?\n/).filter(Boolean).length;
	if (changed !== undefined) parts.push(changed > 0 ? `${changed} uncommitted` : "clean");
	if (head.ok && head.text.trim()) parts.push(`head ${head.text.trim().slice(0, 72)}`);
	if (tracking.ok) {
		const [behind, ahead] = tracking.text.trim().split(/\s+/).map(Number);
		if (Number.isFinite(ahead) && ahead > 0) parts.push(`ahead ${ahead}`);
		if (Number.isFinite(behind) && behind > 0) parts.push(`behind ${behind}`);
	}
	const line = `git: ${branch.text.trim()}${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
	return [line];
}

export interface GitChange {
	code: string;
	path: string;
	original?: string;
}

export interface GitNumstat {
	added: string;
	deleted: string;
}

export function parseStatusPorcelain(text: string): GitChange[] {
	const records = text.split("\u0000");
	const changes: GitChange[] = [];
	for (let index = 0; index < records.length; index++) {
		const record = records[index];
		if (!record || record.length < 4) continue;
		const code = record.slice(0, 2);
		const path = record.slice(3);
		const renamed = code.includes("R") || code.includes("C");
		const original = renamed ? records[index + 1] : undefined;
		if (renamed) index += 1;
		changes.push({ code, path, original });
	}
	return changes;
}

/** Parse `git diff --name-status -z`; renames/copies print source, then destination. */
export function parseNameStatus(text: string): GitChange[] {
	const records = text.split("\u0000");
	const changes: GitChange[] = [];
	for (let index = 0; index < records.length;) {
		const code = records[index++];
		if (!code) break;
		const original = code.startsWith("R") || code.startsWith("C") ? records[index++] : undefined;
		const path = records[index++];
		if (path) changes.push({ code, path, original });
	}
	return changes;
}

export function parseNumstat(text: string): Map<string, GitNumstat> {
	const stats = new Map<string, GitNumstat>();
	const records = text.split("\u0000");
	for (let index = 0; index < records.length; index++) {
		const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(records[index]);
		if (!match) continue;
		// -z renames and copies have an empty path field, then source and destination records.
		const path = match[3] || records[index += 2];
		if (path) stats.set(path, { added: match[1], deleted: match[2] });
	}
	return stats;
}

export function countLinesIfText(abs: string): number | undefined {	try {
		const buffer = readFileSync(abs);
		if (buffer.length > MAX_UNTRACKED_SNIFF_BYTES || isBinaryBuffer(buffer)) return undefined;
		const lines = buffer.toString("utf8").split(/\r?\n/);
		return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
	} catch {
		return undefined;
	}
}
