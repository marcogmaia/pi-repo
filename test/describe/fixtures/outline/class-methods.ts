export class Shaper {
	describe(input: string): string {
		const options = { brace: "}" };
		return options.brace + input;
	}

	get area(): number {
		return this.width;
	}

	async reload(): Promise<void> {
		await Promise.resolve();
	}
}
