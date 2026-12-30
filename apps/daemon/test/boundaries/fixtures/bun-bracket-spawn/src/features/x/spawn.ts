export function bad(): void {
	Bun["spawn"](["true"]);
}
