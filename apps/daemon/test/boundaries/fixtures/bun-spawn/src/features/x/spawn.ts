export function bad(): void {
	Bun.spawnSync(["true"]);
}
