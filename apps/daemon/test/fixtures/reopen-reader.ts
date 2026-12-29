import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NotesDoc } from "./notes-doc";

const context = BACKGROUND_CONTEXT;
const dbPath = process.argv[2];
if (dbPath === undefined) {
	throw new Error("missing database path");
}

function assistantText(message: unknown): string {
	if (typeof message !== "object" || message === null) return "";
	const record = message as { role?: unknown; content?: unknown };
	if (record.role !== "assistant" || !Array.isArray(record.content)) return "";
	return record.content
		.filter(
			(block): block is { type: "text"; text: string } =>
				typeof block === "object" &&
				block !== null &&
				(block as { type?: unknown }).type === "text" &&
				typeof (block as { text?: unknown }).text === "string",
		)
		.map((block) => block.text)
		.join("");
}

const models = createModels();
const storage = await openNodeSqliteStorage(dbPath);
const harness = await Harness.open(storage, { models, registry: createRegistry() }, context);
const root = await harness.root(context);
const notes = await harness.snapshot(NotesDoc, root.id, context);
const page = await root.entries({}, 100, undefined, context);
const entries = page.items.map((item) => {
	const message = item.model?.[0];
	return {
		id: item.id,
		kind: item.kind,
		role: message?.role ?? null,
		text: assistantText(message),
	};
});
await harness.close(context);
process.stdout.write(`${JSON.stringify({ rootId: root.id, notes, entries })}\n`);
