import { writeFileSync } from "node:fs";

const marker = process.argv[2];
process.on("SIGTERM", () => {});
if (marker !== undefined) {
	writeFileSync(marker, "ready", "utf8");
}
setInterval(() => {}, 1000);
