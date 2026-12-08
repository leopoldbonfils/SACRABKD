/**
 * Role model and the backend rules for who may assign roles / manage which accounts.
 * Enforced server-side; the admin frontend is not trusted.
 */
const ROLES = ['user', 'viewer', 'editor', 'admin', 'super_admin'];
const ROLE_RANK = { user: 0, viewer: 1, editor: 2, admin: 3, super_admin: 4 };

const STAFF_ROLES = ['viewer', 'editor', 'admin', 'super_admin'];
const PRIVILEGED_ROLES = ['admin', 'super_admin'];
const MEMBERSHIP_STATUSES = ['pending', 'active', 'inactive', 'banned'];

/** Default role and status for anyone who signs up or applies publicly. */
const PUBLIC_DEFAULT_ROLE = 'user';
const PUBLIC_DEFAULT_STATUS = 'pending';

const rank = (role) => (role in ROLE_RANK ? ROLE_RANK[role] : -1);

/**
 * May `actor` assign `newRole` to an account?
 * - super_admin: any role.
 * - admin: roles strictly below admin (user, viewer, editor).
 * - everyone else: may not assign roles.
 */
const canAssignRole = (actor, newRole) => {
  if (!ROLES.includes(newRole)) return false;
  if (actor.role === 'super_admin') return true;
  if (actor.role === 'admin') return rank(newRole) < ROLE_RANK.admin;
  return false;
};

/**
 * May `actor` modify / change the status of / delete `target`?
 * - super_admin: anyone except changing their own role/status (checked separately).
 * - admin: only accounts ranked below admin.
 * - editor: only ordinary members (role "user").
 */
const canManageAccount = (actor, target) => {
  if (actor.role === 'super_admin') return true;
  if (actor.role === 'admin') return rank(target.role) < ROLE_RANK.admin;
  if (actor.role === 'editor') return target.role === 'user';
  return false;
};

module.exports = {
  ROLES,
  ROLE_RANK,
  STAFF_ROLES,
  PRIVILEGED_ROLES,
  MEMBERSHIP_STATUSES,
  PUBLIC_DEFAULT_ROLE,
  PUBLIC_DEFAULT_STATUS,
  canAssignRole,
  canManageAccount,
};
