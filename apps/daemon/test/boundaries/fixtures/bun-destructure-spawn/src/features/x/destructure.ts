const { spawn } = Bun;

export function bad(): void {
	spawn(["true"]);
}
