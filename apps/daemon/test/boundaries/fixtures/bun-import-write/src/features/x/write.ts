import { write } from "bun";

export async function bad(): Promise<void> {
	await write("x.txt", "x");
}
