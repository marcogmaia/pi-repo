import { Type } from "typebox";
import { basename, dirname, join, relative, resolve } from "node:path";

import { SKIP_DIRS } from "../constants.ts";
import { parseCmake } from "../describe/build/cmake.ts";
import { findManifests } from "../describe/manifests.ts";
import { binaryVersion, relPosix, toPosix } from "../substrate/paths.ts";
import { dedupe, extensionCounts, formatCounts, walk } from "../substrate/walk.ts";
import type { CmakeParse } from "../describe/build/cmake.ts";
import type { RunBinary } from "../substrate/paths.ts";
import type { WalkOptions } from "../substrate/walk.ts";

// ---------------------------------------------------------------------------
// modules
// ---------------------------------------------------------------------------

export async function findCmakeLists(run: RunBinary, cwd: string, root: string, options: WalkOptions): Promise<string[]> {
	const searchRel = relPosix(cwd, root);
	const pathArgs = searchRel === "." ? [] : [searchRel];

	if (await binaryVersion(run, "fd") !== undefined) {
		const args = ["--type", "f", "--hidden", "--glob", "CMakeLists.txt"];
		if (options.includeIgnored) args.push("--no-ignore");
		else for (const skip of SKIP_DIRS) args.push("--exclude", skip);
		for (const pattern of options.exclude ?? []) args.push("--exclude", pattern);
		args.push(...pathArgs);
		const result = await run("fd", args, cwd, true);
		if (result.ok) {
			return result.text
				.split(/\r?\n/)
				.filter(Boolean)
				.map((entry) => resolve(cwd, entry))
				.sort();
		}
	}

	return walk(root, { ...options, maxDepth: 20, includeDirs: false })
		.entries.filter((entry) => basename(entry.rel) === "CMakeLists.txt")
		.map((entry) => entry.abs)
		.sort();
}

export function addReverseLink(map: Map<string, Set<string>>, target: string, user: string): void {
	const existing = map.get(target);
	if (existing) {
		existing.add(user);
		return;
	}
	map.set(target, new Set([user]));
}

export function renderModuleBlock(
	cwd: string,
	base: string,
	file: string,
	parsed: CmakeParse,
	reverse: Map<string, Set<string>>,
	options: WalkOptions,
): string {
	const directory = dirname(file);
	// One label per CMakeLists is cheap and identifies the block; keep it cwd-relative.
	const rel = relPosix(cwd, directory);
	const { entries } = walk(directory, { ...options, maxDepth: 8, includeDirs: false });
	const fileCount = entries.filter((entry) => !entry.dir).length;
	const counts = formatCounts(extensionCounts(entries));

	const lines: string[] = [`${rel}/  ${fileCount} files${counts ? `  (${counts})` : ""}`];

	for (const target of parsed.targets) {
		const links = dedupe(target.links);
		const forward = links.length > 0 ? ` -> ${links.join(", ")}` : "";
		lines.push(`  ${target.kind} ${target.name}${forward}`);

		const extras: string[] = [];
		const users = [...(reverse.get(target.name) ?? [])].filter((user) => user !== target.name);
		if (users.length > 0) {
			extras.push(`<- ${users.slice(0, 6).join(", ")}${users.length > 6 ? ` +${users.length - 6}` : ""}`);
		}
		const includes = dedupe(target.includes);
		if (includes.length > 0) {
			extras.push(`inc: ${includes.slice(0, 4).join(", ")}${includes.length > 4 ? ` +${includes.length - 4}` : ""}`);
		}
		if (extras.length > 0) lines.push(`    ${extras.join("   ")}`);
	}

	for (const extra of parsed.linkOnly) {
		const links = dedupe(extra.links).filter((link) => link !== extra.name);
		if (links.length > 0) lines.push(`  (links) ${extra.name} -> ${links.join(", ")}`);
	}

	if (parsed.subdirs.length > 0) {
		const rendered = parsed.subdirs.map((subdir) => subdir.resolved ?? `${subdir.raw} (unresolved)`);
		lines.push(`  subdirs: ${rendered.join(", ")}`);
	}
	return lines.join("\n");
}

export function modulesFallback(cwd: string, root: string, base: string, limit: number, options: WalkOptions): string {
	const manifests = findManifests(base, root, 4, options).filter(
		(manifest) => manifest.kind !== "cmake-presets" && manifest.kind !== "vcpkg",
	);
	const roots = [...new Set(manifests.map((manifest) => toPosix(manifest.file).split("/").slice(0, -1).join("/")))].filter(
		Boolean,
	);
	const blocks: string[] = [];
	for (const dir of roots.slice(0, limit)) {
		const { entries } = walk(resolve(base, dir), { ...options, maxDepth: 8, includeDirs: false });
		const fileCount = entries.filter((entry) => !entry.dir).length;
		const summary = formatCounts(extensionCounts(entries));
		blocks.push(`${dir}/  ${fileCount} files${summary ? `  (${summary})` : ""}`);
	}
	const manifestLines = manifests.map(
		(manifest) =>
			`  ${manifest.file}  [${manifest.kind}]${manifest.details.length > 0 ? `  ${manifest.details.join(" | ")}` : ""}`,
	);
	if (blocks.length === 0 && manifestLines.length === 0) {
		return `No CMake or project manifests under ${relPosix(cwd, root)}. Use action=tree or action=overview.`;
	}
	return [
		`No CMakeLists.txt under ${relPosix(cwd, root)} - showing project roots instead.`,
		"",
		blocks.length > 0 ? `project roots:\n${blocks.join("\n")}` : "",
		manifestLines.length > 0 ? `manifests:\n${manifestLines.join("\n")}` : "",
	]
		.filter(Boolean)
		.join("\n");
}

export async function actionModules(run: RunBinary, cwd: string, root: string, base: string, limit: number, options: WalkOptions): Promise<string> {
	const files = await findCmakeLists(run, cwd, root, options);
	if (files.length === 0) return modulesFallback(cwd, root, base, limit, options);

	const parsed = files.map((file) => ({ file, parsed: parseCmake(base, file) }));

	const reverse = new Map<string, Set<string>>();
	for (const entry of parsed) {
		for (const target of entry.parsed.targets) {
			if (target.kind === "alias") continue;
			for (const link of target.links) addReverseLink(reverse, link, target.name);
		}
		for (const extra of entry.parsed.linkOnly) {
			for (const link of extra.links) addReverseLink(reverse, link, extra.name);
		}
	}

	const blocks: string[] = [];
	for (const entry of parsed.slice(0, limit)) {
		if (entry.parsed.targets.length === 0 && entry.parsed.subdirs.length === 0 && entry.parsed.linkOnly.length === 0) {
			continue;
		}
		blocks.push(renderModuleBlock(cwd, base, entry.file, entry.parsed, reverse, options));
	}

	const header = `CMake modules under ${relPosix(cwd, root)} (${files.length} CMakeLists.txt)`;
	const footer = files.length > limit ? `\n... ${files.length - limit} more CMakeLists.txt (raise limit to see them).` : "";
	return `${header}\n\n${blocks.join("\n\n")}${footer}`;
}

