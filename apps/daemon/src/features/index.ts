export {
	createRegisterProject,
	createRegisterProjectService,
	listProjectsRoute,
	registerProjectRoute,
	type RegisterProjectOptions,
	type RegisterProjectService,
	type RegisterProjectServiceDeps,
} from "./register-project/index";
export {
	createGrantAuthority,
	grantCreateRoute,
	grantPayloadHash,
	grantRevokeRoute,
	type GrantAuthorityDeps,
	type GrantAuthorityService,
} from "./grant-authority/index";
export type FeaturesLayer = "features";
