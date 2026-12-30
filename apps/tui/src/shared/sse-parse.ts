export type SseEvent = {
	readonly event: string;
	readonly data: unknown;
	readonly rawData: string;
	readonly replay?: boolean;
};

export function parseSseBlock(block: string): SseEvent | null {
	let event = "message";
	let replay = false;
	const dataLines: string[] = [];
	for (const line of block.split(/\r?\n/)) {
		if (line === "" || line.startsWith(":")) {
			continue;
		}
		if (line.startsWith("event:")) {
			event = line.slice("event:".length).trim();
			continue;
		}
		if (line.startsWith("x-replay:")) {
			replay = line.slice("x-replay:".length).trim() === "1";
			continue;
		}
		if (line.startsWith("data:")) {
			const value = line.slice("data:".length);
			dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
		}
	}
	if (dataLines.length === 0) {
		return null;
	}
	const rawData = dataLines.join("\n");
	let data: unknown = rawData;
	try {
		data = JSON.parse(rawData) as unknown;
	} catch {
		data = rawData;
	}
	return replay ? { event, data, rawData, replay: true } : { event, data, rawData };
}

export async function readSseStream(
	response: Response,
	onEvent: (event: SseEvent) => void,
): Promise<void> {
	if (response.body === null) {
		return;
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8");
	let buffer = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			buffer += decoder.decode(value, { stream: true });
			for (;;) {
				const match = /\r?\n\r?\n/.exec(buffer);
				if (match === null || match.index === undefined) {
					break;
				}
				const block = buffer.slice(0, match.index);
				buffer = buffer.slice(match.index + match[0].length);
				const event = parseSseBlock(block);
				if (event !== null) {
					onEvent(event);
				}
			}
		}
		buffer += decoder.decode();
		const rest = parseSseBlock(buffer);
		if (rest !== null) {
			onEvent(rest);
		}
	} finally {
		reader.releaseLock();
	}
}
