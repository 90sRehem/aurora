import { randomBytes } from "node:crypto";

export function randomToken(bytes = 32): string {
	return randomBytes(bytes).toString("base64url");
}

export function newInstanceId(): string {
	return randomToken(32);
}

export function newToken(): string {
	return randomToken(32);
}

export function newPrefixedId(prefix: string): string {
	return `${prefix}_${randomBytes(12).toString("base64url")}`;
}

export function isoNow(now: () => Date = () => new Date()): string {
	return now().toISOString();
}
