import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { relPosix } from "../substrate/paths.ts";
import { walk } from "../substrate/walk.ts";
import type { WalkOptions } from "../substrate/walk.ts";

// ---------------------------------------------------------------------------
// manifests
// ---------------------------------------------------------------------------

export interface ManifestInfo {
	file: string;
	kind: string;
	details: string[];
}

export function readJson(file: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

export function describeManifest(base: string, file: string): ManifestInfo | undefined {
	const lower = basename(file).toLowerCase();
	const rel = relPosix(base, file);

	if (lower === "package.json") {
		const data = readJson(file);
		if (!data) return { file: rel, kind: "npm", details: ["unreadable package.json"] };
		const details: string[] = [];
		if (typeof data.name === "string") details.push(data.name);
		const scripts = data.scripts && typeof data.scripts === "object" ? Object.keys(data.scripts) : [];
		if (scripts.length > 0) details.push(`scripts: ${scripts.slice(0, 10).join(",")}`);
		const deps = data.dependencies && typeof data.dependencies === "object" ? Object.keys(data.dependencies) : [];
		if (deps.length > 0) details.push(`deps: ${deps.length}`);
		if (Array.isArray(data.workspaces)) details.push("workspaces");
		return { file: rel, kind: "npm", details };
	}
	if (lower === "pyproject.toml" || lower === "setup.py" || lower === "setup.cfg" || lower === "requirements.txt") {
		return { file: rel, kind: "python", details: [] };
	}
	if (lower === "cargo.toml") return { file: rel, kind: "rust", details: [] };
	if (lower === "go.mod") return { file: rel, kind: "go", details: [] };
	if (lower === "cmakelists.txt") return { file: rel, kind: "cmake", details: [] };
	if (lower === "cmakepresets.json") {
		const data = readJson(file);
		const presets = Array.isArray(data?.configurePresets)
			? (data?.configurePresets as Array<Record<string, unknown> | null>)
			: [];
		const visible = presets
			.filter((preset) => preset !== null && typeof preset === "object")
			.filter((preset) => !preset.hidden)
			.map((preset) => String(preset.name));
		return { file: rel, kind: "cmake-presets", details: visible.length > 0 ? [visible.join(", ")] : [] };
	}
	if (lower === "vcpkg.json") {
		const data = readJson(file);
		const deps = Array.isArray(data?.dependencies)
			? (data?.dependencies as Array<string | { name?: string } | null>)
					.map((dep) => (typeof dep === "string" ? dep : dep && typeof dep === "object" ? String(dep.name ?? "?") : ""))
					.filter(Boolean)
			: [];
		return { file: rel, kind: "vcpkg", details: deps.length > 0 ? [deps.join(", ")] : [] };
	}
	if (lower.endsWith(".sln")) return { file: rel, kind: "dotnet", details: [] };
	if (lower.endsWith(".csproj")) return { file: rel, kind: "dotnet", details: [] };
	if (lower === "makefile" || lower === "gnumakefile") return { file: rel, kind: "make", details: [] };
	if (lower === "dockerfile" || lower.startsWith("dockerfile.")) return { file: rel, kind: "docker", details: [] };
	if (lower === "docker-compose.yml" || lower === "docker-compose.yaml") {
		return { file: rel, kind: "docker-compose", details: [] };
	}
	if (lower === ".gitlab-ci.yml") return { file: rel, kind: "ci", details: ["gitlab"] };
	if (lower === "azure-pipelines.yml") return { file: rel, kind: "ci", details: ["azure"] };
	if (lower === "conanfile.txt" || lower === "conanfile.py") return { file: rel, kind: "conan", details: [] };
	return undefined;
}

export function findManifests(base: string, root: string, maxDepth: number, options: WalkOptions): ManifestInfo[] {
	const { entries } = walk(root, { ...options, maxDepth, includeDirs: false });
	const results: ManifestInfo[] = [];
	for (const entry of entries) {
		if (entry.dir) continue;
		const info = describeManifest(base, entry.abs);
		if (info) results.push(info);
	}
	return results.sort((a, b) => a.file.localeCompare(b.file));
}

