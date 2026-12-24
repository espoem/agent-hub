import type { RoleProfileConfig } from './types';

/** A role that is neither read-only nor limited to reviewing changes files. */
export function isWritingRole(
	roleCfg: Pick<RoleProfileConfig, 'readOnly' | 'routing'> | null | undefined,
): boolean {
	return Boolean(
		roleCfg && roleCfg.readOnly !== true && roleCfg.routing?.ownership !== 'review_only',
	);
}
