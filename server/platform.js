import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, config } from './config.js';
import { workspaceDb, setWorkspaceResolver, setPlatformLogger, saveSettings } from './db.js';
import { withWorkspace } from './context.js';
import { hashPassword, verifyPassword } from './passwords.js';

// The platform database: who can sign in, which workspace (business) they belong to, which WhatsApp
// number belongs to which workspace, and what the super admin did. Workspace data itself lives in
// one SQLite file per workspace (db.js).

export const pdb = new DatabaseSync(path.join(DATA_DIR, 'platform.sqlite'));
pdb.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
pdb.exec(`
CREATE TABLE IF NOT EXISTS workspaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  status_reason TEXT,
  db_file TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  approved_at TEXT
);
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'agent',
  chat_scope TEXT NOT NULL DEFAULT 'selected',
  active INTEGER NOT NULL DEFAULT 1,
  is_super_admin INTEGER NOT NULL DEFAULT 0,
  last_login TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_accounts_ws ON accounts(workspace_id);
CREATE TABLE IF NOT EXISTS engine_sessions (
  session_id TEXT PRIMARY KEY,
  workspace_id INTEGER REFERENCES workspaces(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS api_key_index (
  key_hash TEXT PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS platform_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  account_id INTEGER,
  workspace_id INTEGER,
  meta TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON platform_audit(created_at);
CREATE TABLE IF NOT EXISTS seen_events (
  key TEXT PRIMARY KEY,
  seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

const cache = new Map();
function pstmt(sql) {
  let s = cache.get(sql);
  if (!s) {
    s = pdb.prepare(sql);
    cache.set(sql, s);
  }
  return s;
}
export const pall = (sql, ...p) => pstmt(sql).all(...p);
export const pget = (sql, ...p) => pstmt(sql).get(...p);
export const prun = (sql, ...p) => pstmt(sql).run(...p);
const nowIso = () => new Date().toISOString();

setWorkspaceResolver((id) => {
  const w = pget('SELECT db_file FROM workspaces WHERE id = ?', id);
  if (!w?.db_file) throw new Error(`Workspace ${id} does not exist.`);
  return path.join(DATA_DIR, w.db_file);
});

// ---------- audit log (super admin) ----------
export function audit(type, message, { level = 'info', meta = null, accountId = null, workspaceId = null } = {}) {
  prun(
    'INSERT INTO platform_audit(type, level, message, account_id, workspace_id, meta) VALUES(?, ?, ?, ?, ?, ?)',
    type,
    level,
    message,
    accountId,
    workspaceId,
    meta ? JSON.stringify(meta) : null,
  );
}
setPlatformLogger((type, message, opts) => audit(type, message, opts));

// ---------- platform settings ----------
const SETTING_DEFAULTS = {
  // open: anyone can sign up and use their workspace immediately.
  // closed: only the super admin can create workspaces.
  signupMode: 'open',
};
export function platformSetting(key) {
  const row = pget('SELECT value FROM platform_settings WHERE key = ?', key);
  if (!row) return SETTING_DEFAULTS[key];
  try {
    return JSON.parse(row.value);
  } catch {
    return SETTING_DEFAULTS[key];
  }
}
export function setPlatformSetting(key, value) {
  prun(
    'INSERT INTO platform_settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    JSON.stringify(value),
  );
}

/** Shared secret the WhatsApp engine signs its webhook deliveries with. */
export function engineWebhookSecret() {
  let secret = platformSetting('engineWebhookSecret');
  if (!secret) {
    secret = crypto.randomBytes(24).toString('hex');
    setPlatformSetting('engineWebhookSecret', secret);
  }
  return secret;
}

/** False when this event key was already handled (engine retries, Meta redeliveries). */
export function firstTime(key) {
  if (!key) return true;
  return prun('INSERT OR IGNORE INTO seen_events(key) VALUES(?)', String(key)).changes > 0;
}

// ---------- workspaces ----------
export const getWorkspace = (id) => pget('SELECT * FROM workspaces WHERE id = ?', id);
export const listWorkspaces = () => pall('SELECT * FROM workspaces ORDER BY id');

export function createWorkspace(name, status = 'active', dbFile = null) {
  const info = prun(
    'INSERT INTO workspaces(name, status, db_file, approved_at) VALUES(?, ?, ?, ?)',
    name,
    status,
    dbFile || '',
    status === 'active' ? nowIso() : null,
  );
  const id = Number(info.lastInsertRowid);
  if (!dbFile) prun('UPDATE workspaces SET db_file = ? WHERE id = ?', path.join('workspaces', `ws-${id}.sqlite`), id);
  workspaceDb(id);
  withWorkspace(id, () => saveSettings('general', { businessName: name }));
  return getWorkspace(id);
}

export function setWorkspaceStatus(id, status, reason = null) {
  prun(
    'UPDATE workspaces SET status = ?, status_reason = ?, approved_at = CASE WHEN ? = \'active\' THEN COALESCE(approved_at, ?) ELSE approved_at END WHERE id = ?',
    status,
    reason,
    status,
    nowIso(),
    id,
  );
}

/** The super admin's own workspace: server-wide env keys (Anthropic, Meta, lead form) belong to it only. */
export function primaryWorkspaceId() {
  return (
    pget('SELECT workspace_id FROM accounts WHERE is_super_admin = 1 ORDER BY id LIMIT 1')?.workspace_id ??
    pget('SELECT id FROM workspaces ORDER BY id LIMIT 1')?.id ??
    null
  );
}

// ---------- accounts ----------
export const getAccount = (id) => pget('SELECT * FROM accounts WHERE id = ?', id);
export const findAccountByEmail = (email) => pget('SELECT * FROM accounts WHERE email = ?', String(email || '').trim());
export const workspaceAccounts = (wsId) =>
  pall(
    'SELECT id, name, email, role, chat_scope, active, is_super_admin, last_login, created_at FROM accounts WHERE workspace_id = ? ORDER BY id',
    wsId,
  );

// The workspace database keeps a copy of its people for joins (assignee names, note authors).
function mirror(acc) {
  workspaceDb(acc.workspace_id)
    .db.prepare(
      `INSERT INTO users(id, name, email, password_hash, role, active, created_at) VALUES(?, ?, ?, '', ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, email = excluded.email, role = excluded.role, active = excluded.active`,
    )
    .run(acc.id, acc.name, acc.email, acc.role, acc.active, acc.created_at);
}

export function createAccount({
  id = null,
  workspaceId,
  name,
  email,
  password,
  passwordHash,
  role = 'agent',
  chatScope = 'selected',
  isSuperAdmin = false,
  active = 1,
  lastLogin = null,
  createdAt = null,
}) {
  const info = prun(
    `INSERT INTO accounts(id, workspace_id, name, email, password_hash, role, chat_scope, active, is_super_admin, last_login, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
    id,
    workspaceId,
    String(name).trim(),
    String(email).trim(),
    passwordHash || hashPassword(password),
    role,
    chatScope,
    active ? 1 : 0,
    isSuperAdmin ? 1 : 0,
    lastLogin,
    createdAt,
  );
  const acc = getAccount(id ?? Number(info.lastInsertRowid));
  mirror(acc);
  return acc;
}

export function updateAccount(id, { name, role, chatScope, active, password } = {}) {
  if (name !== undefined) prun('UPDATE accounts SET name = ? WHERE id = ?', String(name).trim(), id);
  if (role !== undefined) prun('UPDATE accounts SET role = ? WHERE id = ?', role, id);
  if (chatScope !== undefined) prun('UPDATE accounts SET chat_scope = ? WHERE id = ?', chatScope === 'all' ? 'all' : 'selected', id);
  if (active !== undefined) prun('UPDATE accounts SET active = ? WHERE id = ?', active ? 1 : 0, id);
  if (password !== undefined) prun('UPDATE accounts SET password_hash = ? WHERE id = ?', hashPassword(password), id);
  const acc = getAccount(id);
  if (acc) mirror(acc);
  return acc;
}

export function deleteAccount(id) {
  const acc = getAccount(id);
  if (!acc) return;
  prun('DELETE FROM accounts WHERE id = ?', id);
  const { db } = workspaceDb(acc.workspace_id);
  db.prepare('DELETE FROM conversation_access WHERE user_id = ?').run(id);
  db.prepare('UPDATE conversations SET assigned_to = NULL WHERE assigned_to = ?').run(id);
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
}

export const touchLogin = (id) => prun('UPDATE accounts SET last_login = ? WHERE id = ?', nowIso(), id);

// ---------- WhatsApp numbers (engine sessions) → workspace ----------
export const sessionWorkspace = (sessionId) =>
  pget('SELECT workspace_id FROM engine_sessions WHERE session_id = ?', sessionId)?.workspace_id ?? null;
export const workspaceSessionIds = (wsId) =>
  pall('SELECT session_id FROM engine_sessions WHERE workspace_id = ?', wsId).map((r) => r.session_id);
export const allSessionOwners = () => pall('SELECT session_id, workspace_id FROM engine_sessions');

export function assignSession(sessionId, wsId) {
  prun(
    `INSERT INTO engine_sessions(session_id, workspace_id) VALUES(?, ?)
     ON CONFLICT(session_id) DO UPDATE SET workspace_id = excluded.workspace_id`,
    sessionId,
    wsId ?? null,
  );
}
export const forgetSessionOwner = (sessionId) => prun('DELETE FROM engine_sessions WHERE session_id = ?', sessionId);

// ---------- public API keys → workspace ----------
export const indexApiKey = (hash, wsId) =>
  prun('INSERT OR REPLACE INTO api_key_index(key_hash, workspace_id) VALUES(?, ?)', hash, wsId);
export const apiKeyWorkspace = (hash) => pget('SELECT workspace_id FROM api_key_index WHERE key_hash = ?', hash)?.workspace_id ?? null;

// ---------- start-up: upgrade old installs, make sure the super admin exists ----------
function migrateLegacy() {
  const legacy = path.join(DATA_DIR, 'wabridge.sqlite');
  if (pget('SELECT 1 FROM workspaces LIMIT 1') || !fs.existsSync(legacy)) return null;
  // Before workspaces existed everything lived in data/wabridge.sqlite. It becomes workspace 1 as is:
  // nothing is copied or deleted, so all chats, contacts and settings stay where they were.
  const id = Number(prun("INSERT INTO workspaces(name, status, db_file, approved_at) VALUES('My workspace', 'active', 'wabridge.sqlite', ?)", nowIso()).lastInsertRowid);
  const { db } = workspaceDb(id);
  const setting = (key) => {
    try {
      return JSON.parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value || '{}');
    } catch {
      return {};
    }
  };
  if (setting('general').businessName) prun('UPDATE workspaces SET name = ? WHERE id = ?', setting('general').businessName, id);
  const users = db.prepare('SELECT * FROM users ORDER BY id').all();
  const ownerId = (users.find((u) => u.role === 'admin') || users[0])?.id;
  for (const u of users) {
    if (findAccountByEmail(u.email)) continue;
    createAccount({
      id: u.id,
      workspaceId: id,
      name: u.name,
      email: u.email,
      passwordHash: u.password_hash,
      role: u.id === ownerId ? 'owner' : u.role === 'admin' ? 'admin' : 'agent',
      // Team members used to see every chat; from now on the owner shares chats with them.
      chatScope: u.id === ownerId ? 'all' : 'selected',
      active: u.active,
      lastLogin: u.last_login,
      createdAt: u.created_at,
    });
  }
  // Passwords now live in the platform database only.
  db.exec("UPDATE users SET password_hash = ''");
  if (setting('engine').webhookSecret) setPlatformSetting('engineWebhookSecret', setting('engine').webhookSecret);
  for (const n of db.prepare('SELECT session_id FROM numbers').all()) {
    if (n.session_id !== 'meta-cloud') assignSession(n.session_id, id);
  }
  for (const k of db.prepare('SELECT key_hash FROM api_keys').all()) indexApiKey(k.key_hash, id);
  audit('platform.upgraded', `Existing data moved into workspace "${getWorkspace(id).name}" (${users.length} team members)`, { workspaceId: id });
  return id;
}

function ensureSuperAdmin() {
  const { email, password, name } = config.superAdmin;
  if (!email) {
    // No env settings: the first owner runs the platform (the person who installed it).
    if (!pget('SELECT 1 FROM accounts WHERE is_super_admin = 1')) {
      const first = pget("SELECT id FROM accounts WHERE role = 'owner' ORDER BY id LIMIT 1") || pget('SELECT id FROM accounts ORDER BY id LIMIT 1');
      if (first) prun('UPDATE accounts SET is_super_admin = 1 WHERE id = ?', first.id);
    }
    return null;
  }
  const strong = Boolean(password && password.length >= 8);
  let acc = findAccountByEmail(email);
  if (!acc) {
    if (!strong) {
      console.warn('[WaBridge] SUPER_ADMIN_EMAIL is set, but SUPER_ADMIN_PASSWORD is missing or shorter than 8 characters. The super admin was not created.');
      return null;
    }
    const all = listWorkspaces();
    const empty = all.find((w) => !pget('SELECT 1 FROM accounts WHERE workspace_id = ?', w.id));
    let wsId = empty?.id;
    if (!wsId && all.length === 1 && all[0].db_file === 'wabridge.sqlite') {
      // An install upgraded from before workspaces: its owner is almost certainly the same person,
      // so the super admin takes over as owner and the old owner account keeps full access as an admin.
      wsId = all[0].id;
      for (const o of pall("SELECT id FROM accounts WHERE workspace_id = ? AND role = 'owner'", wsId)) {
        updateAccount(o.id, { role: 'admin', chatScope: 'all' });
      }
    }
    if (!wsId) wsId = createWorkspace(`${name}'s workspace`).id;
    acc = createAccount({ workspaceId: wsId, name, email, password, role: 'owner', chatScope: 'all', isSuperAdmin: true });
    audit('superadmin.created', `Super admin ${email} created`, { accountId: acc.id, workspaceId: wsId });
  } else {
    if (strong && !verifyPassword(password, acc.password_hash)) {
      updateAccount(acc.id, { password });
      audit('superadmin.password', 'Super admin password updated from the server settings', { accountId: acc.id });
    }
    prun('UPDATE accounts SET is_super_admin = 1, active = 1 WHERE id = ?', acc.id);
    if (!pget("SELECT 1 FROM accounts WHERE workspace_id = ? AND role = 'owner'", acc.workspace_id)) {
      updateAccount(acc.id, { role: 'owner', chatScope: 'all' });
    }
  }
  // The server settings are the single source of truth for who runs the platform.
  prun('UPDATE accounts SET is_super_admin = 0 WHERE id != ? AND is_super_admin = 1', acc.id);
  setWorkspaceStatus(acc.workspace_id, 'active');
  return acc;
}

export function bootstrap() {
  const migrated = migrateLegacy();
  // Auto-activate any workspaces left waiting for approval from earlier installs and remove approval gating.
  const unlocked = prun(
    "UPDATE workspaces SET status = 'active', approved_at = COALESCE(approved_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE status = 'pending'",
  ).changes;
  if (unlocked > 0) audit('platform.upgraded', `Activated ${unlocked} existing workspace(s) automatically (self sign-up enabled)`);
  if (platformSetting('signupMode') === 'approval') setPlatformSetting('signupMode', 'open');
  const superAdmin = ensureSuperAdmin();
  return { migrated, superAdmin };
}

/** Run `fn` once per workspace (housekeeping, campaign runner), each inside its own context. */
export function forEachWorkspace(fn, { activeOnly = false } = {}) {
  for (const w of listWorkspaces()) {
    if (activeOnly && w.status !== 'active') continue;
    try {
      withWorkspace(w.id, () => fn(w));
    } catch (e) {
      console.error(`[WaBridge] workspace ${w.id}: ${e.message}`);
    }
  }
}

export function platformHousekeeping() {
  prun("DELETE FROM seen_events WHERE seen_at < datetime('now', '-3 days')");
  prun("DELETE FROM platform_audit WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-365 days')");
}
