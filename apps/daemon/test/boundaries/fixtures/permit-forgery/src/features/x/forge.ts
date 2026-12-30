import { createEffectPermit } from "../../shared/effect-context";

export function forge(): unknown {
	return createEffectPermit({
		operationId: "op_1",
		action: "repo.write",
		capability: "edit",
		canonicalTarget: "/repo/file.txt",
		origin: "session",
		projectId: "prj_1",
		sessionId: "ses_1",
	});
}
