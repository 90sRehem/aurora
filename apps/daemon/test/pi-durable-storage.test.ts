import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, type SubmissionId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NotesDoc } from "./fixtures/notes-doc";

type Reopened = {
	rootId: number;
	notes: { items: string[] };
	entries: { id: number; kind: string; role: string | null; text: string }[];
};

function runWorker(args: string[], cwd: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["run", ...args], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.once("error", reject);
		child.once("exit", (code) => {
			if (code === 0) {
				resolve(stdout);
			} else {
				reject(new Error(`worker exited ${code}: ${stderr}`));
			}
		});
	});
}

async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path)) {
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return true;
}

describe("pi-durable sqlite storage under Bun", () => {
	test("commits a turn, closes, and reopens the same file in a fresh Bun subprocess", async () => {
		const dir = await mkdtemp(join(tmpdir(), "aurora-pi-durable-"));
		const dbPath = join(dir, "session.db");
		const cwd = join(import.meta.dir, "..");
		try {
			const context = BACKGROUND_CONTEXT;
			const faux = fauxProvider();
			faux.setResponses([fauxAssistantMessage("OK")]);
			const models = createModels();
			models.setProvider(faux.provider);
			const storage = await openNodeSqliteStorage(dbPath);
			const harness = await Harness.open(storage, { models, registry: createRegistry() }, context);
			const root = await harness.root(context, {
				agent: { model: { provider: "faux", modelId: "faux-1" } },
			});
			await root.commit(async (tx) => {
				(await tx.doc(NotesDoc, root.id)).items.push("durable hello");
			}, context);
			const submission = await root.submit({ type: "input", content: "Reply with OK" }, context);
			const settled = await submission.wait(context);
			expect(settled.status).toBe("done");
			expect(settled.type).toBe("input");
			expect(faux.state.callCount).toBe(1);
			const rootId = root.id;
			await harness.close(context);

			const output = await runWorker(["test/fixtures/reopen-reader.ts", dbPath], cwd);
			const reopened = JSON.parse(output.trim()) as Reopened;
			expect(reopened.rootId).toBe(rootId);
			expect(reopened.notes).toEqual({ items: ["durable hello"] });
			const roles = reopened.entries.map((entry) => entry.role);
			expect(roles).toContain("user");
			expect(roles).toContain("assistant");
			const assistant = reopened.entries.find((entry) => entry.role === "assistant");
			expect(assistant?.text).toBe("OK");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}, 20_000);

	test("recovers a turn interrupted by SIGKILL in a fresh Bun subprocess", async () => {
		const dir = await mkdtemp(join(tmpdir(), "aurora-pi-durable-crash-"));
		const dbPath = join(dir, "session.db");
		const startedMarker = join(dir, "started");
		const submissionMarker = join(dir, "submission");
		const cwd = join(import.meta.dir, "..");
		const context = BACKGROUND_CONTEXT;
		try {
			const child = spawn(
				process.execPath,
				["run", "test/fixtures/crash-worker.ts", dbPath, startedMarker, submissionMarker],
				{ cwd, stdio: ["ignore", "ignore", "ignore"] },
			);
			const exited = new Promise<void>((resolve) => {
				child.once("exit", () => resolve());
			});
			expect(await waitForFile(startedMarker, 10_000)).toBe(true);
			const submissionId = Number(readFileSync(submissionMarker, "utf8").trim()) as SubmissionId;
			child.kill("SIGKILL");
			await exited;

			const faux = fauxProvider();
			faux.setResponses([fauxAssistantMessage("resumed OK")]);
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
			const root = await harness.root(context);
			const recovered = await harness.submission(submissionId, context);
			expect(recovered).toBeDefined();
			harness.resume();
			await harness.waitForIdle(context);
			const settled = recovered === undefined ? undefined : await recovered.wait(context);
			expect(settled?.status).toBe("done");
			expect(settled?.type).toBe("input");
			const page = await root.entries({}, 20, undefined, context);
			const assistant = page.items.find((item) => item.model?.[0]?.role === "assistant");
			const message = assistant?.model?.[0];
			const text =
				message?.role === "assistant"
					? message.content
							.filter((block) => block.type === "text")
							.map((block) => block.text)
							.join("")
					: "";
			expect(text).toBe("resumed OK");
			await harness.close(context);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}, 20_000);
});
