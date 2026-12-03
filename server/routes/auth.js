import { Router } from 'express';
import { hashPassword, verifyPassword, issueSession, clearSession, currentUser, requireUser } from '../auth.js';
import { withWorkspace } from '../context.js';
import { saveSettings } from '../db.js';
import { pget, prun, getAccount, createWorkspace, createAccount, findAccountByEmail, listWorkspaces, platformSetting, audit } from '../platform.js';
import { chatSharingChanged } from '../services/events.js';

const r = Router();
const accountsCount = () => pget('SELECT COUNT(*) AS n FROM accounts').n;
const bad = (msg, status = 400, code) => Object.assign(new Error(msg), { status, code });

function validate({ name, email, password }) {
  if (!name?.trim()) throw bad('Name is required.');
  if (!/^\S+@\S+\.\S+$/.test(email || '')) throw bad('Enter a valid email address.');
  if (!password || password.length < 8) throw bad('Password must be at least 8 characters.');
}

// ---------- brute-force protection ----------
// After 8 wrong passwords for one email, or 20 from one IP, within 15 minutes, that email or IP has to
// wait. Successful sign-ins clear the email's counter.
const WINDOW_MS = 15 * 60 * 1000;
const failures = new Map();
function recent(key) {
  const list = (failures.get(key) || []).filter((t) => Date.now() - t < WINDOW_MS);
  failures.set(key, list);
  return list;
}
function assertNotLocked(ip, email) {
  const byEmail = recent(`e:${email}`);
  const byIp = recent(`i:${ip}`);
  if (byEmail.length >= 8 || byIp.length >= 20) {
    const oldest = Math.min(...[...byEmail, ...byIp]);
    const minutes = Math.max(1, Math.ceil((oldest + WINDOW_MS - Date.now()) / 60000));
    throw bad(`Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, 429, 'TOO_MANY_ATTEMPTS');
  }
}
function recordFailure(ip, email) {
  for (const key of [`e:${email}`, `i:${ip}`]) failures.set(key, [...recent(key), Date.now()]);
  if (failures.size > 20000) failures.clear();
}

// Sign-ups: at most 5 per IP per hour.
const signups = new Map();
function signupLimited(ip) {
  const list = (signups.get(ip) || []).filter((t) => Date.now() - t < 3600000);
  list.push(Date.now());
  signups.set(ip, list);
  if (signups.size > 5000) signups.clear();
  return list.length > 5;
}

r.get('/state', (req, res) => {
  res.json({
    setupRequired: accountsCount() === 0,
    signupMode: platformSetting('signupMode'),
    user: currentUser(req),
  });
});

// First run without SUPER_ADMIN_EMAIL: the first person becomes owner and super admin.
r.post('/setup', (req, res) => {
  if (accountsCount() > 0) throw bad('Setup is already complete. Please sign in.', 409);
  const { name, email, password, businessName } = req.body || {};
  validate({ name, email, password });
  const empty = listWorkspaces().find((w) => !pget('SELECT 1 FROM accounts WHERE workspace_id = ?', w.id));
  const ws = empty || createWorkspace(businessName?.trim() || 'My workspace');
  if (empty && businessName?.trim()) {
    prun('UPDATE workspaces SET name = ? WHERE id = ?', businessName.trim(), ws.id);
    withWorkspace(ws.id, () => saveSettings('general', { businessName: businessName.trim() }));
  }
  const acc = createAccount({ workspaceId: ws.id, name, email, password, role: 'owner', chatScope: 'all', isSuperAdmin: true });
  issueSession(res, acc);
  audit('auth.setup', `Platform set up by ${acc.name}`, { accountId: acc.id, workspaceId: ws.id });
  res.json({ user: userFromAccount(acc.id) });
});

// Self sign-up: a new business gets its own empty active workspace immediately (no admin approval needed).
r.post('/signup', (req, res) => {
  const mode = platformSetting('signupMode');
  if (mode === 'closed') throw bad('Sign-ups are closed. Ask the administrator for an account.', 403, 'SIGNUP_CLOSED');
  if (signupLimited(req.ip)) throw bad('Too many sign-ups from this network. Try again later.', 429);
  const { name, email, password, businessName } = req.body || {};
  validate({ name, email, password });
  if (!businessName?.trim()) throw bad('Enter your business name.');
  if (findAccountByEmail(email)) throw bad('An account with this email already exists. Sign in instead.', 409);
  const ws = createWorkspace(businessName.trim().slice(0, 80), 'active');
  const acc = createAccount({ workspaceId: ws.id, name, email, password, role: 'owner', chatScope: 'all' });
  audit('workspace.signup', `${ws.name} signed up (${acc.email})`, {
    accountId: acc.id,
    workspaceId: ws.id,
    meta: { ip: req.ip },
  });
  issueSession(res, acc);
  res.json({ user: userFromAccount(acc.id) });
});

r.post('/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  assertNotLocked(req.ip, email);
  const acc = findAccountByEmail(email);
  if (!acc || !acc.active || !verifyPassword(password, acc.password_hash)) {
    recordFailure(req.ip, email);
    if (acc) audit('auth.failed', `Wrong password for ${acc.email}`, { level: 'warn', accountId: acc.id, workspaceId: acc.workspace_id, meta: { ip: req.ip } });
    throw bad('Wrong email or password.', 401);
  }
  failures.delete(`e:${email}`);
  issueSession(res, acc);
  audit('auth.login', `${acc.name} (${acc.email}) signed in`, {
    accountId: acc.id,
    workspaceId: acc.workspace_id,
    meta: { ip: req.ip, role: acc.role },
  });
  res.json({ user: userFromAccount(acc.id) });
});

r.post('/logout', (req, res) => {
  const user = currentUser(req);
  if (user) {
    audit('auth.logout', `${user.name} (${user.email}) signed out`, {
      accountId: user.id,
      workspaceId: user.workspaceId,
      meta: { role: user.role },
    });
  }
  clearSession(res);
  res.json({ ok: true });
});

r.get('/me', requireUser, (req, res) => res.json({ user: req.user }));

r.post('/password', (req, res) => {
  const user = currentUser(req);
  if (!user) throw bad('Please sign in.', 401);
  const { current, next } = req.body || {};
  const acc = pget('SELECT password_hash FROM accounts WHERE id = ?', user.id);
  if (!verifyPassword(String(current || ''), acc.password_hash)) throw bad('Current password is wrong.', 401);
  if (!next || next.length < 8) throw bad('New password must be at least 8 characters.');
  prun('UPDATE accounts SET password_hash = ? WHERE id = ?', hashPassword(next), user.id);
  const updated = getAccount(user.id);
  if (updated) {
    issueSession(res, updated);
    chatSharingChanged(updated.workspace_id);
  }
  res.json({ ok: true });
});

// The cookie was only just set on the response, so build the user object from the account itself.
function userFromAccount(id) {
  const acc = pget(
    `SELECT a.*, w.name AS workspace_name, w.status AS workspace_status FROM accounts a JOIN workspaces w ON w.id = a.workspace_id WHERE a.id = ?`,
    id,
  );
  return {
    id: acc.id,
    name: acc.name,
    email: acc.email,
    role: acc.role,
    chatScope: acc.role === 'owner' ? 'all' : acc.chat_scope,
    workspaceId: acc.workspace_id,
    workspaceName: acc.workspace_name,
    workspaceStatus: acc.workspace_status,
    isSuperAdmin: Boolean(acc.is_super_admin),
    viewing: null,
  };
}

export default r;
