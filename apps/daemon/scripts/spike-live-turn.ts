import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, InMemoryCredentialStore, type Credential } from "@earendil-works/pi-ai";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const out = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

async function loadPiCredentials(): Promise<InMemoryCredentialStore> {
	const authPath = join(homedir(), ".pi", "agent", "auth.json");
	const parsed = JSON.parse(await readFile(authPath, "utf8")) as unknown;
	const store = new InMemoryCredentialStore();
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return store;
	}
	for (const [providerId, value] of Object.entries(parsed)) {
		if (typeof value !== "object" || value === null) continue;
		const type = (value as Record<string, unknown>).type;
		if (type !== "api_key" && type !== "oauth") continue;
		const credential = value as Credential;
		await store.modify(providerId, async () => credential);
	}
	return store;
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

const context = BACKGROUND_CONTEXT;
const dbPath = process.argv[2] ?? ".specs/spikes/live-turn.db";
const credentials = await loadPiCredentials();
const models = createModels({ credentials });
models.setProvider(opencodeGoProvider());
const storage = await openNodeSqliteStorage(dbPath);
const harness = await Harness.open(storage, { models, registry: createRegistry() }, context);
const root = await harness.root(context, {
	agent: { model: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" } },
});
const existing = await root.entries({}, 100, undefined, context);
out(`mode=${existing.items.length === 0 ? "live-turn" : "reopen"}`);
out(`db=${dbPath} root=${root.id} existingEntries=${existing.items.length}`);

if (existing.items.length === 0) {
	const started = Date.now();
	const submission = await root.submit({ type: "input", content: "Reply with OK" }, context);
	const settled = await submission.wait(context);
	out(`status=${settled.status} type=${settled.type} elapsedMs=${Date.now() - started}`);
	if (settled.status !== "done" || settled.type !== "input") {
		throw new Error(`live turn did not complete: ${settled.status}/${settled.type}`);
	}
}

const page = await root.entries({}, 100, undefined, context);
for (const item of page.items) {
	const message = item.model?.[0];
	if (message?.role === "assistant") {
		out(`entry=${item.id} role=assistant text=${JSON.stringify(assistantText(message))}`);
	} else if (message?.role === "user") {
		out(`entry=${item.id} role=user`);
	}
}
await harness.close(context);
out("harness closed");
