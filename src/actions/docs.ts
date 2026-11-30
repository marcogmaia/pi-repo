import { readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

import { MAX_DOC_BYTES } from "../constants.ts";
import { globToRegExp, relPosix } from "../substrate/paths.ts";
import { walk } from "../substrate/walk.ts";
import type { WalkOptions } from "../substrate/walk.ts";

// ---------------------------------------------------------------------------
// docs
// ---------------------------------------------------------------------------

export interface MarkdownSummary {
	title?: string;
	sections: string[];
}

export function markdownSummary(text: string): MarkdownSummary {
	let title: string | undefined;
	const sections: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const level1 = /^#\s+(.+?)\s*#*\s*$/.exec(line);
		if (level1 && !title) {
			title = level1[1];
			continue;
		}
		const level2 = /^##\s+(.+?)\s*#*\s*$/.exec(line);
		if (level2) {
			sections.push(level2[1]);
			if (sections.length >= 100) break;
		}
	}
	return { title, sections };
}

export function actionDocs(
	cwd: string,
	root: string,
	base: string,
	pattern: string | undefined,
	limit: number,
	options: WalkOptions,
): string {
	const matcher = globToRegExp(pattern || "*.md");
	const { entries } = walk(root, { ...options, maxDepth: 6, includeDirs: false });
	const files = entries
		.filter((entry) => !entry.dir && (matcher.test(entry.rel) || matcher.test(basename(entry.rel))))
		.sort((left, right) => left.rel.localeCompare(right.rel));
	if (files.length === 0) return `No documents matching "${pattern || "*.md"}" under ${relPosix(cwd, root)}.`;

	const groups = new Map<string, string[]>();
	for (const file of files.slice(0, limit)) {
		const rel = relPosix(base, file.abs);
		let summary: MarkdownSummary = { sections: [] };
		try {
			if (statSync(file.abs).size <= MAX_DOC_BYTES) summary = markdownSummary(readFileSync(file.abs, "utf8"));
		} catch {
			summary = { sections: [] };
		}
		const title = summary.title ?? basename(rel, extname(rel));
		const shown = summary.sections.slice(0, 3);
		const extra = summary.sections.length > shown.length ? ` +${summary.sections.length - shown.length}` : "";
		const parts = [title];
		if (shown.length > 0) parts.push(`[${shown.join(" | ")}${extra}]`);
		const directory = dirname(rel);
		const key = directory === "." ? "./" : `${directory}/`;
		const line = `  ${rel}  -  ${parts.join("  ")}`;
		groups.set(key, [...(groups.get(key) ?? []), line]);
	}

	const lines: string[] = [`docs under ${relPosix(cwd, root)} (${files.length} file(s))`];
	for (const key of [...groups.keys()].sort()) {
		lines.push("", key);
		lines.push(...(groups.get(key) ?? []));
	}
	if (files.length > limit) lines.push("", `... ${files.length - limit} more file(s) (raise limit).`);
	return lines.join("\n");
}

