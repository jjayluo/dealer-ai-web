import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { passwordHash } from './passwords.mjs';
import { isValidEmail } from './shared.mjs';
import { SUPPORTED_LANGUAGES } from './translate.mjs';
import { ROLES, USER_STATUSES, roleRank, managerRoles, ApiError, fail, integerParam } from './schema.mjs';

export const userMethods = {
  requireManager(actor) {
    if (!managerRoles.includes(actor.role)) throw new ApiError(403, 'FORBIDDEN', 'Manager access required');
  },
  userView(user, actor) {
    const { password_hash, auth_version, active, ...rest } = user;
    return { ...rest, active: Boolean(active), is_self: user.id === actor.id };
  },
  updateOwnProfile(actor, input) {
    if (!input || Array.isArray(input) || typeof input !== 'object') fail('body', 'Expected a JSON object');
    const keys = Object.keys(input);
    if (!keys.length) fail('preferred_language', `Allowed: ${SUPPORTED_LANGUAGES.join(', ')}`);
    for (const key of keys) if (key !== 'preferred_language') fail(key, 'Unknown or read-only field');
    if (typeof input.preferred_language !== 'string' || !SUPPORTED_LANGUAGES.includes(input.preferred_language)) {
      fail('preferred_language', `Allowed: ${SUPPORTED_LANGUAGES.join(', ')}`);
    }
    const now = new Date().toISOString();
    return this.transaction(() => {
      const target = this.db.prepare('SELECT * FROM users WHERE id = ? AND organization_id = ?').get(actor.id, actor.organization_id);
      if (!target) throw new ApiError(404, 'NOT_FOUND', 'User not found');
      this.db.prepare('UPDATE users SET preferred_language = ?, updated_at = ? WHERE id = ? AND organization_id = ?')
        .run(input.preferred_language, now, actor.id, actor.organization_id);
      if (target.preferred_language !== input.preferred_language) {
        this.audit('users', actor.id, actor, 'profile_updated', {
          preferred_language: { before: target.preferred_language ?? 'en', after: input.preferred_language },
        });
      }
      return this.userView(this.db.prepare('SELECT * FROM users WHERE id = ?').get(actor.id), actor);
    });
  },
  listUsers(actor, params = new URLSearchParams()) {
    this.requireManager(actor);
    const page = integerParam(params, 'page', 1, 1000000);
    const page_size = integerParam(params, 'page_size', 20, 100);
    let rows = this.db.prepare('SELECT * FROM users WHERE organization_id = ? ORDER BY name, email').all(actor.organization_id);
    const allUsers = rows;
    const status = params.get('status');
    if (status) {
      if (!USER_STATUSES.includes(status)) throw new ApiError(422, 'VALIDATION_ERROR', 'Invalid status', { status: `Allowed: ${USER_STATUSES.join(', ')}` });
      rows = rows.filter(user => user.status === status);
    }
    const role = params.get('role');
    if (role) {
      if (!ROLES.includes(role)) throw new ApiError(422, 'VALIDATION_ERROR', 'Invalid role', { role: `Allowed: ${ROLES.join(', ')}` });
      rows = rows.filter(user => user.role === role);
    }
    const q = params.get('q')?.trim().toLowerCase();
    if (q) rows = rows.filter(user => user.name.toLowerCase().includes(q) || user.email.toLowerCase().includes(q));
    const total = rows.length;
    const counts = { total: allUsers.length, by_status: Object.fromEntries(USER_STATUSES.map(value => [value, allUsers.filter(user => user.status === value).length])) };
    const invitations = this.db.prepare('SELECT id, user_id, expires_at FROM invitations WHERE organization_id = ? AND accepted_at IS NULL AND revoked_at IS NULL').all(actor.organization_id);
    const pending = new Map(invitations.map(invitation => [invitation.user_id, invitation]));
    return {
      data: rows.slice((page - 1) * page_size, page * page_size).map(user => {
        const view = this.userView(user, actor);
        if (user.status === 'invited' && pending.has(user.id)) {
          const invitation = pending.get(user.id);
          view.invitation = { id: invitation.id, expires_at: invitation.expires_at };
        }
        return view;
      }),
      pagination: { page, page_size, total, total_pages: Math.ceil(total / page_size) },
      counts,
    };
  },
  getUser(id, actor) {
    this.requireManager(actor);
    const user = this.db.prepare('SELECT * FROM users WHERE id = ? AND organization_id = ?').get(id, actor.organization_id);
    if (!user) throw new ApiError(404, 'NOT_FOUND', 'User not found');
    const view = this.userView(user, actor);
    if (user.status === 'invited') {
      const invitation = this.db.prepare('SELECT id, expires_at FROM invitations WHERE user_id = ? AND organization_id = ? AND accepted_at IS NULL AND revoked_at IS NULL').get(id, actor.organization_id);
      if (invitation) view.invitation = invitation;
    }
    return view;
  },
  listInvitations(actor) {
    this.requireManager(actor);
    return this.db.prepare(`SELECT i.id, i.email, i.role, i.user_id, i.expires_at, i.created_at
      FROM invitations i JOIN users u ON u.id = i.user_id
      WHERE i.organization_id = ? AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? AND u.status = 'invited'
      ORDER BY i.created_at DESC`).all(actor.organization_id, new Date().toISOString());
  },
  createInvitation(input, actor) {
    this.requireManager(actor);
    if (!input || Array.isArray(input) || typeof input !== 'object') fail('body', 'Expected a JSON object');
    for (const key of Object.keys(input)) if (!['email', 'name', 'role', 'role_ids'].includes(key)) fail(key, 'Unknown field');
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (!isValidEmail(email)) fail('email', 'Invalid email address');
    let role = input.role;
    if (input.role_ids !== undefined) {
      if (!Array.isArray(input.role_ids) || input.role_ids.length !== 1) fail('role_ids', 'This local version supports exactly one role per user');
      if (role !== undefined && role !== input.role_ids[0]) fail('role_ids', 'role and role_ids disagree');
      role = input.role_ids[0];
    }
    if (!ROLES.includes(role)) fail('role', `Allowed: ${ROLES.join(', ')}`);
    if (roleRank[role] > roleRank[actor.role]) throw new ApiError(403, 'FORBIDDEN', 'Managers cannot grant a role above their own');
    let name;
    if (input.name !== undefined) {
      if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 200) fail('name', 'Enter a name of 1–200 characters');
      name = input.name.trim();
    }
    const existing = this.db.prepare('SELECT id, organization_id, status FROM users WHERE email = ?').get(email);
    if (existing) {
      if (existing.organization_id === actor.organization_id && existing.status === 'invited') throw new ApiError(409, 'INVITATION_PENDING', 'This email already has a pending invitation');
      throw new ApiError(409, 'EMAIL_EXISTS', 'A user with this email already exists');
    }
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    try {
      return this.transaction(() => {
        const id = randomUUID();
        const userId = randomUUID();
        const displayName = name || email.split('@')[0];
        this.db.prepare(`INSERT INTO users (id, organization_id, email, name, role, password_hash, active, status, auth_version, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 0, 'invited', 0, ?, ?)`).run(userId, actor.organization_id, email, displayName, role, `${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`, now.toISOString(), now.toISOString());
        this.db.prepare('INSERT INTO invitations (id, organization_id, user_id, email, role, token_hash, invited_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, actor.organization_id, userId, email, role, createHash('sha256').update(token).digest('hex'), actor.id, expires.toISOString(), now.toISOString());
        this.audit('users', userId, actor, 'user_invited', { email, role });
        return { id, user_id: userId, email, name: displayName, role, status: 'invited', expires_at: expires.toISOString(), token, accept_path: '/api/v1/auth/accept-invitation' };
      });
    } catch (error) {
      if (error.code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint failed/.test(error.message)) throw new ApiError(409, 'EMAIL_EXISTS', 'A user with this email already exists');
      throw error;
    }
  },
  acceptInvitation(input) {
    if (!input || Array.isArray(input) || typeof input !== 'object') fail('body', 'Expected a JSON object');
    for (const key of Object.keys(input)) if (!['token', 'name', 'password'].includes(key)) fail(key, 'Unknown field');
    if (typeof input.token !== 'string' || input.token.length < 20 || input.token.length > 200) fail('token', 'Invalid invitation token');
    if (typeof input.password !== 'string' || input.password.length < 10 || input.password.length > 200) fail('password', 'Use 10–200 characters');
    let name;
    if (input.name !== undefined) {
      if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 200) fail('name', 'Enter a name of 1–200 characters');
      name = input.name.trim();
    }
    const now = new Date().toISOString();
    const tokenHash = createHash('sha256').update(input.token).digest('hex');
    return this.transaction(() => {
      const invitation = this.db.prepare('SELECT * FROM invitations WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL').get(tokenHash);
      if (!invitation || invitation.expires_at <= now) throw new ApiError(422, 'INVALID_INVITATION', 'This invitation is invalid or has expired');
      const user = this.db.prepare('SELECT * FROM users WHERE id = ? AND organization_id = ?').get(invitation.user_id, invitation.organization_id);
      if (!user || user.status !== 'invited') throw new ApiError(409, 'INVITATION_USED', 'This invitation has already been used');
      this.db.prepare('UPDATE users SET name = ?, password_hash = ?, status = ?, active = 1, auth_version = auth_version + 1, updated_at = ? WHERE id = ? AND organization_id = ?')
        .run(name || user.name, passwordHash(input.password), 'active', now, user.id, invitation.organization_id);
      this.db.prepare('UPDATE invitations SET accepted_at = ? WHERE id = ?').run(now, invitation.id);
      this.audit('users', user.id, { id: user.id, organization_id: invitation.organization_id, role: user.role }, 'invitation_accepted', { email: user.email });
      return this.db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    });
  },
  updateUser(id, input, actor) {
    this.requireManager(actor);
    if (!input || Array.isArray(input) || typeof input !== 'object') fail('body', 'Expected a JSON object');
    for (const key of Object.keys(input)) if (!['name', 'role', 'status'].includes(key)) fail(key, 'Unknown or read-only field');
    return this.transaction(() => {
      const target = this.db.prepare('SELECT * FROM users WHERE id = ? AND organization_id = ?').get(id, actor.organization_id);
      if (!target) throw new ApiError(404, 'NOT_FOUND', 'User not found');
      if (roleRank[target.role] > roleRank[actor.role]) throw new ApiError(403, 'FORBIDDEN', 'Managers cannot modify a user with a higher role');
      const next = { name: target.name, role: target.role, status: target.status };
      if (Object.hasOwn(input, 'name')) {
        if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 200) fail('name', 'Enter a name of 1–200 characters');
        next.name = input.name.trim();
      }
      if (Object.hasOwn(input, 'role')) {
        if (!ROLES.includes(input.role)) fail('role', `Allowed: ${ROLES.join(', ')}`);
        if (roleRank[input.role] > roleRank[actor.role]) throw new ApiError(403, 'FORBIDDEN', 'Managers cannot grant a role above their own');
        next.role = input.role;
      }
      if (Object.hasOwn(input, 'status')) {
        if (!['active', 'disabled'].includes(input.status)) fail('status', 'Allowed: active, disabled');
        if (target.status === 'invited') throw new ApiError(409, 'INVITATION_PENDING', 'Revoke the invitation instead of changing its status');
        next.status = input.status;
      }
      if (target.role === 'owner' && target.status === 'active' && (next.role !== 'owner' || next.status !== 'active')) {
        const owners = this.db.prepare("SELECT COUNT(*) AS total FROM users WHERE organization_id = ? AND role = 'owner' AND status = 'active' AND active = 1").get(actor.organization_id).total;
        if (owners <= 1) throw new ApiError(409, 'LAST_OWNER', 'The last active owner cannot be demoted or disabled');
      }
      const authChanged = next.role !== target.role || next.status !== target.status;
      const now = new Date().toISOString();
      this.db.prepare('UPDATE users SET name = ?, role = ?, status = ?, active = ?, auth_version = auth_version + ?, updated_at = ? WHERE id = ? AND organization_id = ?')
        .run(next.name, next.role, next.status, next.status === 'active' ? 1 : 0, authChanged ? 1 : 0, now, id, actor.organization_id);
      if (target.status === 'invited' && next.role !== target.role) this.db.prepare('UPDATE invitations SET role = ? WHERE user_id = ? AND organization_id = ? AND accepted_at IS NULL AND revoked_at IS NULL').run(next.role, id, actor.organization_id);
      const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) => target[key] !== value).map(([key, value]) => [key, { before: target[key], after: value }]));
      this.audit('users', id, actor, 'user_updated', changes);
      return this.userView(this.db.prepare('SELECT * FROM users WHERE id = ?').get(id), actor);
    });
  },
  revokeInvitation(id, actor) {
    this.requireManager(actor);
    return this.transaction(() => {
      const invitation = this.db.prepare('SELECT * FROM invitations WHERE id = ? AND organization_id = ? AND accepted_at IS NULL AND revoked_at IS NULL').get(id, actor.organization_id);
      if (!invitation) throw new ApiError(404, 'NOT_FOUND', 'Invitation not found');
      const now = new Date().toISOString();
      const target = this.db.prepare('SELECT * FROM users WHERE id = ? AND organization_id = ?').get(invitation.user_id, actor.organization_id);
      if (target) {
        if (roleRank[target.role] > roleRank[actor.role]) throw new ApiError(403, 'FORBIDDEN', 'Managers cannot modify a user with a higher role');
        this.db.prepare("UPDATE users SET status = 'disabled', active = 0, auth_version = auth_version + 1, updated_at = ? WHERE id = ? AND organization_id = ? AND status = 'invited'").run(now, target.id, actor.organization_id);
      }
      this.db.prepare('UPDATE invitations SET revoked_at = ? WHERE id = ?').run(now, id);
      this.audit('users', invitation.user_id, actor, 'invitation_revoked', { email: invitation.email });
    });
  },
  activeUser(id, organizationId) {
    return this.db.prepare('SELECT id, name, role FROM users WHERE id = ? AND organization_id = ? AND active = 1').get(id, organizationId);
  },
};
