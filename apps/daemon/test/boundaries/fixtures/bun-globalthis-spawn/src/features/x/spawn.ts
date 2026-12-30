export function bad(): void {
	const { spawn } = globalThis.Bun;
	spawn(["true"]);
}
