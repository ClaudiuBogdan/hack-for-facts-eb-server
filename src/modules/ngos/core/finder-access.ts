/** The permission of the NGO finder, as it stands on the user in the sign-in service. */
export const NGO_FINDER_PERMISSION = 'ngos:advanced';

export interface PermissionCheck {
  /** False too when the permission cannot be read. */
  hasPermission(input: { userId: string; permissionName: string }): Promise<boolean>;
}

/** Fails closed: without a check (the finder is off) or without a user, the answer is no. */
export const mayUseNgoFinder = async (
  permissions: PermissionCheck | undefined,
  userId: string | null
): Promise<boolean> =>
  permissions !== undefined &&
  userId !== null &&
  (await permissions.hasPermission({ userId, permissionName: NGO_FINDER_PERMISSION }));
