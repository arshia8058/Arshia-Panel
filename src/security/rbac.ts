export const ROLES = ['owner', 'admin', 'operator', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'dashboard.read', 'users.read', 'users.write', 'users.bulk', 'subscriptions.manage', 'configs.write',
  'protocols.manage', 'servers.manage', 'analytics.read', 'logs.read', 'bot.manage', 'settings.write',
  'admins.manage', 'backup.manage', 'system.manage'
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ: Permission[] = ['dashboard.read', 'users.read', 'analytics.read', 'logs.read'];
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  owner: [...PERMISSIONS],
  admin: PERMISSIONS.filter((p) => p !== 'admins.manage'),
  // an operator may only use its own dashboard, create its own users and manage those users; every other
  // section stays closed (the mission's RBAC rule, enforced here and by ownership checks in the routes)
  operator: ['users.read', 'users.write'],
  viewer: READ
};

export function can(role: string, perm: Permission): boolean {
  return (ROLE_PERMISSIONS[role as Role] ?? []).includes(perm);
}
