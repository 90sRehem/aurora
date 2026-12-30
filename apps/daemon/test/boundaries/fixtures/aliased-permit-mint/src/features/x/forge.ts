import { createEffectPermit as mk } from "../../shared/effect-context";

export function forge(): unknown {
	return mk({
		operationId: "op_1",
		action: "repo.write",
		capability: "edit",
		canonicalTarget: "/repo/file.txt",
		origin: "session",
		projectId: "prj_1",
		sessionId: "ses_1",
	});
}
