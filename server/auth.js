import crypto from 'node:crypto';
import { config } from './config.js';
import { get, run, nowIso } from './db.js';
import { context } from './context.js';
import { pget, getWorkspace, touchLogin, apiKeyWorkspace, primaryWorkspaceId } from './platform.js';
import { apiActor } from './access.js';

export { hashPassword, verifyPassword } from './passwords.js';
export { requireAdmin, requireOwner } from './access.js';

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const COOKIE = 'wb_session';

// ---------- signed session tokens ----------
const b64 = (buf) => Buffer.from(buf).toString('base64url');
function sessionFingerprint(acc) {
  return crypto
    .createHmac('sha256', config.secret)
    .update(`${acc.id}:${acc.workspace_id}:${String(acc.email || '').toLowerCase()}:${acc.password_hash}:${acc.created_at}`)
    .digest('hex')
    .slice(0, 16);
}
function sign(payload) {
  const body = b64(JSON.stringify(payload));
  const mac = crypto.createHmac('sha256', config.secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}
function unsign(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const expected = crypto.createHmac('sha256', config.secret).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/** `view` is a workspace id the super admin is looking at (read-only). */
export function issueSession(res, user, { view = null } = {}) {
  const token = sign({
    uid: user.id,
    wid: user.workspace_id,
    fp: sessionFingerprint(user),
    view: view || undefined,
    exp: Date.now() + TOKEN_TTL_MS,
  });
  const parts = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.floor(TOKEN_TTL_MS / 1000)}`];
  if (config.cookieSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
  if (!view) touchLogin(user.id);
}
export function clearSession(res) {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${config.cookieSecure ? '; Secure' : ''}`,
  );
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) {
      try {
        return decodeURIComponent(v.join('='));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** The signed-in person, with their workspace and (for the super admin) the workspace being viewed. */
export function currentUser(req) {
  const payload = unsign(readCookie(req, COOKIE));
  if (!payload) return null;
  const acc = pget(
    `SELECT a.*, w.name AS workspace_name, w.status AS workspace_status
       FROM accounts a JOIN workspaces w ON w.id = a.workspace_id WHERE a.id = ?`,
    payload.uid,
  );
  if (!acc || !acc.active) return null;
  if (payload.wid !== acc.workspace_id || payload.fp !== sessionFingerprint(acc)) return null;
  const superAdmin = Boolean(acc.is_super_admin);
  const viewed = superAdmin && payload.view && Number(payload.view) !== acc.workspace_id ? getWorkspace(payload.view) : null;
  return {
    id: acc.id,
    name: acc.name,
    email: acc.email,
    role: acc.role,
    chatScope: acc.role === 'owner' ? 'all' : acc.chat_scope,
    workspaceId: acc.workspace_id,
    workspaceName: acc.workspace_name,
    workspaceStatus: acc.workspace_status,
    isSuperAdmin: superAdmin,
    viewing: viewed ? { id: viewed.id, name: viewed.name, status: viewed.status } : null,
  };
}

/**
 * Signed-in dashboard requests. Runs the rest of the request inside the user's workspace (or the one
 * the super admin is viewing, read-only). Workspaces waiting for approval or suspended get a 403.
 */
export function requireUser(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  req.user = user;
  if (!user.viewing && user.workspaceStatus !== 'active') {
    const pending = user.workspaceStatus === 'pending';
    return res.status(403).json({
      error: pending ? 'Your workspace is waiting for approval.' : 'This workspace is suspended. Contact the platform administrator.',
      code: pending ? 'WORKSPACE_PENDING' : 'WORKSPACE_SUSPENDED',
    });
  }
  if (user.viewing && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return res.status(403).json({ error: 'You are viewing this workspace as super admin (read-only).', code: 'READ_ONLY_VIEW' });
  }
  const wsId = user.viewing?.id ?? user.workspaceId;
  req.wsId = wsId;
  context.run({ wsId, user }, next);
}

export function requireSuperAdmin(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  if (!user.isSuperAdmin) return res.status(403).json({ error: 'Super admin only.', code: 'FORBIDDEN' });
  req.user = user;
  next();
}

// ---------- public API keys ----------
export const hashKey = (key) => crypto.createHmac('sha256', config.secret).update(key).digest('hex');

export function createApiKey() {
  const key = `wb_live_${crypto.randomBytes(24).toString('base64url')}`;
  return { key, prefix: key.slice(0, 14), hash: hashKey(key) };
}

/** X-WaBridge-Key → the workspace the key belongs to. The request then runs inside that workspace. */
export function requireApiKey(req, res, next) {
  const raw = req.headers['x-wabridge-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '';
  if (!raw) return res.status(401).json({ error: 'Missing X-WaBridge-Key header.' });
  const hash = hashKey(String(raw));
  const wsId = apiKeyWorkspace(hash);
  const ws = wsId ? getWorkspace(wsId) : null;
  if (!ws) return res.status(401).json({ error: 'Invalid or revoked API key.' });
  if (ws.status !== 'active') return res.status(403).json({ error: 'This workspace is not active.', code: 'WORKSPACE_INACTIVE' });
  context.run({ wsId: ws.id, user: { ...apiActor, id: null } }, () => {
    const row = get('SELECT id, name, scope, revoked FROM api_keys WHERE key_hash = ?', hash);
    if (!row || row.revoked) return res.status(401).json({ error: 'Invalid or revoked API key.' });
    run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', nowIso(), row.id);
    req.apiKey = row;
    req.user = { ...apiActor, id: null };
    req.wsId = ws.id;
    next();
  });
}
