import { defineDoc } from "@earendil-works/pi-durable";

export const NotesDoc = defineDoc<{ items: string[] }>({
	kind: "spike.notes",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: [] }),
	checkpointWhen: () => false,
});
