import { statSync } from "node:fs";
import { join, resolve } from "node:path";

import { pathKey, toPosix } from "./paths.ts";
import type { RunBinary } from "./paths.ts";

// ---------------------------------------------------------------------------
// ignore handling
// ---------------------------------------------------------------------------

/**
 * Set of paths git considers present (tracked plus untracked-but-not-ignored).
 * A directory is reachable only if some allowed file lives under it, which is
 * enough to keep gitignored trees out of walks without an ignore-file parser.
 */
export interface IgnoreIndex {
	files: Set<string>;
	dirs: Set<string>;
}

export async function buildIgnoreIndex(run: RunBinary, root: string): Promise<IgnoreIndex | undefined> {
	try {
		if (!statSync(root).isDirectory()) return undefined;
	} catch {
		return undefined;
	}
	const result = await run("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root);
	if (!result.ok) return undefined;

	const files = new Set<string>();
	const dirs = new Set<string>();
	for (const raw of result.text.split("\u0000")) {
		if (!raw) continue;
		files.add(pathKey(resolve(root, raw)));
		const segments = toPosix(raw).split("/");
		for (let index = 1; index < segments.length; index++) {
			dirs.add(pathKey(resolve(root, segments.slice(0, index).join("/"))));
		}
	}
	return { files, dirs };
}

