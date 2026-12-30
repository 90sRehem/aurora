import { $ } from "bun";

export async function bad(): Promise<void> {
	await $`true`.quiet();
}
