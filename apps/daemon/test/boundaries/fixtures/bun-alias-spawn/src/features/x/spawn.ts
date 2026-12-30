export function bad(): void {
	const B = Bun;
	B.spawn(["true"]);
}
