import { createEffectContext } from "../../shared/effect-context";

export function forge(): unknown {
	return createEffectContext({
		operationId: "op_1",
		action: "project.register",
		capability: "none",
		origin: "operator",
		canonicalTarget: "project:1",
		projectId: null,
		sessionId: null,
	});
}
