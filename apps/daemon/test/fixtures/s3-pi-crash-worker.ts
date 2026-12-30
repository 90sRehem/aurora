import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createPiAuthFileStore,
	createPiDurableExecutor,
} from "../../src/shared/provider-executor";
import { createRedactor } from "../../src/shared/redaction";

const profileDir = process.argv[2];
const markerPath = process.argv[3];
if (profileDir === undefined || markerPath === undefined) {
	throw new Error("missing worker arguments");
}

const redactor = createRedactor();
const faux = fauxProvider({
	models: [{ id: "faux-1", name: "Faux 1", reasoning: true }],
	tokensPerSecond: 20,
	tokenSize: { min: 1, max: 1 },
});
faux.setResponses([fauxAssistantMessage("streaming answer ".repeat(40))]);
const driver = createPiDurableExecutor({
	profileDir,
	redactor,
	credentials: createPiAuthFileStore({
		path: join(profileDir, "auth.json"),
		redactor,
	}),
	registerProviders: (models) => {
		models.setProvider(faux.provider);
	},
});
await driver.ready(new AbortController().signal);
const opened = await driver.openConversation({
	sessionId: "ses_crash",
	cwd: profileDir,
	modelRef: "faux/faux-1",
	thinkingLevel: "high",
	tools: [],
});
let wrote = false;
await driver.startTurn(
	{
		executorRef: opened.executorRef,
		turnId: "trn_crash",
		execKey: "exe_crash",
		history: [],
		content: "long running request",
		mode: "send",
		modelRef: "faux/faux-1",
		thinkingLevel: "high",
	},
	{
		fragment() {
			if (!wrote) {
				wrote = true;
				writeFileSync(
					markerPath,
					JSON.stringify({ executorRef: opened.executorRef, turnId: "trn_crash" }),
					"utf8",
				);
			}
		},
		entry() {},
		tool() {},
		settled() {},
		inputNotPlaced() {},
	},
);
setInterval(() => {}, 1000);
await new Promise(() => {});
