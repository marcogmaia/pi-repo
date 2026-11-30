export function buildReport(
	first: string,
	second: number,
	label?: string,
): string {
	const local = first + second;
	return `${first}:${second}`;
}

export async function later(
	delay: number,
): Promise<void> {
	await Promise.resolve(delay);
}
