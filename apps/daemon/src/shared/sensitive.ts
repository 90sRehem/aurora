const SENSITIVE_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", "secrets"]);
const SENSITIVE_EXACT = new Set([
	".npmrc",
	".netrc",
	".git-credentials",
	".pgpass",
	".pypirc",
	".htpasswd",
	".dockercfg",
	"auth.json",
	"daemon.json",
	"kubeconfig",
]);
const SENSITIVE_SUFFIXES = [
	".pem",
	".key",
	".p12",
	".pfx",
	".jks",
	".keystore",
	".kdbx",
	".tfvars",
];
const SENSITIVE_PREFIXES = [
	".env",
	"id_rsa",
	"id_dsa",
	"id_ecdsa",
	"id_ed25519",
	"terraform.tfstate",
	"credentials",
];

export function isSensitiveName(name: string): boolean {
	const lower = name.toLowerCase();
	if (SENSITIVE_EXACT.has(lower)) return true;
	if (SENSITIVE_DIRS.has(lower)) return true;
	if (SENSITIVE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
	if (SENSITIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
	return /^service-account.*\.json$/.test(lower);
}

export function isSensitivePath(relPath: string): boolean {
	const segments = relPath.split("/").filter((segment) => segment !== "");
	for (const segment of segments) {
		if (SENSITIVE_DIRS.has(segment.toLowerCase())) {
			return true;
		}
	}
	const name = (segments[segments.length - 1] ?? "").toLowerCase();
	return isSensitiveName(name);
}
