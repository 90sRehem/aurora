export type ErrorDetails = Record<string, unknown>;

export class AppError extends Error {
	readonly code: string;
	readonly httpStatus: number;
	readonly details: ErrorDetails;

	constructor(code: string, message: string, httpStatus: number, details: ErrorDetails = {}) {
		super(message);
		this.name = "AppError";
		this.code = code;
		this.httpStatus = httpStatus;
		this.details = details;
	}
}

export function sanitizeMessage(input: string): string {
	const characters: string[] = [];
	for (const character of input) {
		const code = character.codePointAt(0) ?? 0;
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
			characters.push(" ");
		} else {
			characters.push(character);
		}
	}
	const cleaned = characters.join("").replace(/\s+/g, " ").trim();
	return cleaned.length > 300 ? cleaned.slice(0, 300) : cleaned;
}

export function errorBody(
	code: string,
	message: string,
	details: ErrorDetails = {},
): ErrorDetails {
	const body: ErrorDetails = { error: code, message: sanitizeMessage(message) };
	for (const [key, value] of Object.entries(details)) {
		if (key === "error" || key === "message") {
			continue;
		}
		body[key] = value;
	}
	return body;
}
