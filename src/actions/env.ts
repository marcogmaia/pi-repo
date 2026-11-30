import { existsSync } from "node:fs";
import { join } from "node:path";

import { binaryVersion, relPosix } from "../substrate/paths.ts";

import type { RunBinary } from "../substrate/paths.ts";


// ---------------------------------------------------------------------------
// env
// ---------------------------------------------------------------------------

export async function actionEnv(run: RunBinary, cwd: string, root: string): Promise<string> {
	const lines: string[] = [
		`path: ${relPosix(cwd, root)}`,
		`platform: ${process.platform} ${process.arch}  node: ${process.version}`,
		"",
		"tools:",
	];
	const names = ["git", "fd", "rg", "uv", "cmake", "clice", "node"];
	const versions = new Map(await Promise.all(names.map(async (name) => [name, await binaryVersion(run, name)] as const)));
	for (const [name, version] of versions) lines.push(`  ${name.padEnd(6)} ${version ? version.slice(0, 72) : "not found"}`);

	lines.push("", "markers:");
	for (const file of ["CMakeLists.txt", "CMakePresets.json", "compile_commands.json", "pyproject.toml", "vcpkg.json", "clice.toml", ".gitignore"]) {
		lines.push(`  ${existsSync(join(root, file)) ? "yes" : "no "}  ${file}`);
	}
	for (const directory of [".git", ".clice"]) {
		lines.push(`  ${existsSync(join(root, directory)) ? "yes" : "no "}  ${directory}/`);
	}

	const notes: string[] = [];
	if (versions.get("fd") === undefined) notes.push("fd missing: find/modules fall back to a slower filesystem walker");
	if (versions.get("rg") === undefined) notes.push("rg missing: install ripgrep to use action=grep");
	if (notes.length > 0) lines.push("", ...notes.map((note) => `note: ${note}`));
	return lines.join("\n");
}

