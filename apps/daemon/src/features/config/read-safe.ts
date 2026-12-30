import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	openSync,
	readSync,
} from "node:fs";

export type BoundedReadResult =
	| { readonly kind: "ok"; readonly text: string }
	| { readonly kind: "missing" }
	| { readonly kind: "not_regular_file" }
	| { readonly kind: "too_large" }
	| { readonly kind: "error" };

export function readBoundedRegularFile(path: string, maxBytes: number): BoundedReadResult {
	let fd: number;
	try {
		fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
			return { kind: "missing" };
		}
		return { kind: "error" };
	}
	try {
		const stats = fstatSync(fd);
		if (!stats.isFile()) {
			return { kind: "not_regular_file" };
		}
		if (stats.size > maxBytes) {
			return { kind: "too_large" };
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const buffer = Buffer.allocUnsafe(65536);
		for (;;) {
			let bytesRead: number;
			try {
				bytesRead = readSync(fd, buffer, 0, buffer.length, null);
			} catch {
				return { kind: "error" };
			}
			if (bytesRead <= 0) {
				break;
			}
			total += bytesRead;
			if (total > maxBytes) {
				return { kind: "too_large" };
			}
			chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
		}
		return { kind: "ok", text: Buffer.concat(chunks, total).toString("utf8") };
	} finally {
		closeSync(fd);
	}
}
