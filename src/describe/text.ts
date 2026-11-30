import { Buffer } from "node:buffer";

// ---------------------------------------------------------------------------
// text helpers
// ---------------------------------------------------------------------------

/** Fixed-width table cell: right-padded, or clipped with a tilde so long values cannot shift columns. */
export function padCell(text: string, width: number): string {
	return text.length > width ? `${text.slice(0, width - 1)}~` : text.padEnd(width);
}

export function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** ripgrep's JSON output carries matches either as text or base64-encoded bytes. */
export type RgText = { text: string } | { bytes: string };

export function rgText(value: RgText): string {
	return "text" in value ? value.text : Buffer.from(value.bytes, "base64").toString("utf8");
}
