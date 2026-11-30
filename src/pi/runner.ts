import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { MAX_PROCESS_BYTES, PROCESS_TIMEOUT_MS } from "../constants.ts";
import type { RunBinary } from "../substrate/paths.ts";

/**
 * Adapts Pi's `exec` to the substrate's `RunBinary` contract.
 *
 * This is the only bridge between the host runtime and the engine: everything
 * below `src/pi/` receives a `RunBinary` and never sees `ExtensionAPI`. Keeping
 * the adapter here is what lets the engine run under a plain test runner or a
 * CLI, where `pi.exec` does not exist.
 */
export function createRunner(pi: ExtensionAPI, signal?: AbortSignal): RunBinary {
	return async (command, args, cwd, allowNoMatches = false) => {
		signal?.throwIfAborted();
		const result = await pi.exec(command, args, {
			cwd, signal, timeout: PROCESS_TIMEOUT_MS, maxBuffer: MAX_PROCESS_BYTES,
		});
		signal?.throwIfAborted();
		if (result.truncated) return { ok: false, text: "output exceeded the subprocess limit; narrow the scope" };
		if (result.killed) return { ok: false, text: `timed out after ${PROCESS_TIMEOUT_MS / 1000}s` };
		const stderr = result.stderr.trim();
		// Only search calls opt in; Pi can also report spawn failures as code 1, with diagnostics.
		if (result.code === 0 || (allowNoMatches && result.code === 1 && !stderr)) {
			return { ok: true, text: result.stdout };
		}
		return { ok: false, text: stderr || `exited with code ${result.code}` };
	};
}
