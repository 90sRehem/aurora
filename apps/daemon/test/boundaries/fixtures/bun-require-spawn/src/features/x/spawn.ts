export function bad(): void {
	const bun = require("bun");
	bun.spawn(["true"]);
}
