import { writeFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const dbPath = process.argv[2];
const startedMarker = process.argv[3];
const submissionMarker = process.argv[4];
if (dbPath === undefined || startedMarker === undefined || submissionMarker === undefined) {
	throw new Error("missing crash worker arguments");
}

const context = BACKGROUND_CONTEXT;
const faux = fauxProvider();
const hang: FauxResponseFactory = async () => {
	await writeFile(startedMarker, "started", "utf8");
	return await new Promise<never>(() => {});
};
faux.setResponses([hang]);
const models = createModels();
models.setProvider(faux.provider);
const storage = await openNodeSqliteStorage(dbPath);
const harness = await Harness.open(
	storage,
	{
		models,
		registry: createRegistry(),
		settings: { retry: { baseDelayMs: 0, maxAgentDelayMs: 0 } },
	},
	context,
);
const root = await harness.root(context, {
	agent: { model: { provider: "faux", modelId: "faux-1" } },
});
const submission = await root.submit({ type: "input", content: "crash turn" }, context);
await writeFile(submissionMarker, String(submission.id), "utf8");
// Keep the child alive until the parent kills it mid-generation.
setInterval(() => {}, 1000);
