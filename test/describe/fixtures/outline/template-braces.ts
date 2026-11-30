export function buildTemplate(name: string): string {
	const text = `
function ${name}() {
  if (true) {
`;
	return text;
}

export const afterTemplate = 1;
