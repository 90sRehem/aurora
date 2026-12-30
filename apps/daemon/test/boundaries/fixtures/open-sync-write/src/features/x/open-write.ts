import { constants, openSync } from "node:fs";

export function bad(path: string): number {
	const first = openSync(path, "w");
	const second = openSync(path, constants.O_RDWR | constants.O_CREAT);
	return first + second;
}
