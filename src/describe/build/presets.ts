import { existsSync } from "node:fs";
import { join } from "node:path";

import { relPosix } from "../../substrate/paths.ts";
import { readJson } from "../manifests.ts";


// ---------------------------------------------------------------------------
// presets
// ---------------------------------------------------------------------------

export function actionPresets(cwd: string, root: string, base: string): string {
	const candidates = [join(root, "CMakePresets.json"), join(root, "CMakeUserPresets.json")].filter((file) =>
		existsSync(file),
	);
	if (candidates.length === 0) return `No CMakePresets.json under ${relPosix(cwd, root)}.`;

	const lines: string[] = [];
	for (const file of candidates) {
		const data = readJson(file);
		if (!data) {
			lines.push(`${relPosix(base, file)}: invalid JSON`);
			continue;
		}
		lines.push(`${relPosix(base, file)} (version ${String(data.version ?? "?")})`);
		const includes = Array.isArray(data.include) ? data.include.map(String) : [];
		if (includes.length > 0) lines.push(`  includes: ${includes.join(", ")}`);

		for (const key of ["configurePresets", "buildPresets", "testPresets", "packagePresets", "workflowPresets"]) {
			const presets = data[key];
			if (!Array.isArray(presets) || presets.length === 0) continue;
			lines.push(`  ${key}:`);
			for (const preset of presets as Array<Record<string, unknown> | null>) {
				if (!preset || typeof preset !== "object") continue;
				const parts: string[] = [String(preset.name ?? "?")];
				if (preset.hidden) parts.push("(hidden)");
				if (preset.configurePreset) parts.push(`configure=${String(preset.configurePreset)}`);
				if (preset.inherits) {
					parts.push(
						`inherits=${Array.isArray(preset.inherits) ? preset.inherits.join(",") : String(preset.inherits)}`,
					);
				}
				if (preset.generator) parts.push(`generator=${String(preset.generator)}`);
				if (preset.binaryDir) parts.push(`binaryDir=${String(preset.binaryDir)}`);
				const cache =
					preset.cacheVariables && typeof preset.cacheVariables === "object"
						? Object.keys(preset.cacheVariables)
						: [];
				if (cache.length > 0) parts.push(`cache=${cache.slice(0, 8).join(",")}`);
				lines.push(`    ${parts.join("  ")}`);
			}
		}
	}
	return lines.join("\n");
}

