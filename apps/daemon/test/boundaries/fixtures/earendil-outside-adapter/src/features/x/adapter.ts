import { createRegistry } from "@earendil-works/pi-durable";

export function make(): unknown {
	return createRegistry();
}
