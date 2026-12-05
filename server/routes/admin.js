import crypto from 'node:crypto';
import { Router } from 'express';
import { all, get, run, tx, getSettings, saveSettings, DEFAULT_SETTINGS, parseJson, logActivity } from '../db.js';
import { requireAdmin, requireOwner, createApiKey } from '../auth.js';
import { config } from '../config.js';
import { currentWorkspaceId } from '../context.js';
import {
  primaryWorkspaceId,
  indexApiKey,
  workspaceAccounts,
  findAccountByEmail,
  createAccount,
  updateAccount,
  deleteAccount,
  getAccount,
} from '../platform.js';
import { chatSharingChanged, broadcast } from '../services/events.js';
import { isOwner, requireAllChats } from '../access.js';
import { assertSafeHttpUrl } from '../services/text.js';
import { request, engine } from '../services/engine.js';
import { engineState, hookUrl, tick } from '../services/monitor.js';
import { OUTBOUND_EVENTS, testOutbound } from '../services/outbound.js';
import { metaConfig, metaPhoneInfo, metaTemplates, verifyMetaCredentials } from '../services/meta.js';
import { resolveAiSettings } from '../services/ai.js';

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

// ---------------- settings ----------------
export const settings = Router();
const SECRET_KEYS = { ai: ['apiKey'], meta: ['accessToken', 'appSecret'] };
const mask = (v) => (v ? `••••${String(v).slice(-4)}` : '');

settings.get('/', (req, res) => {
  const out = {};
  for (const section of Object.keys(DEFAULT_SETTINGS)) {
    const s = getSettings(section);
    for (const k of SECRET_KEYS[section] || []) {
      s[`${k}Set`] = Boolean(s[k]);
      s[k] = mask(s[k]);
    }
    out[section] = s;
  }
  // Server AI keys (GEMINI_API_KEY / GROQ_API_KEY / ANTHROPIC_API_KEY) only ever cover the primary workspace.
  const effectiveAi = resolveAiSettings();
  out.ai.provider = effectiveAi.provider;
  out.ai.model = effectiveAi.model;
  out.ai.apiKeySet = Boolean(effectiveAi.apiKey);
  out.ai.apiKeyFromEnv = effectiveAi.apiKeyFromEnv;
  const mc = metaConfig();
  out.meta.webhookUrl = `${config.publicUrl}/hooks/meta/${currentWorkspaceId()}`;
  out.meta.verifyTokenSet = Boolean(mc.verifyToken);
  res.json(out);
});

settings.put('/:section', requireAdmin, async (req, res) => {
  const section = req.params.section;
  if (!DEFAULT_SETTINGS[section]) throw bad('Unknown settings section.', 404);
  const patch = {};
  for (const [k, v] of Object.entries(req.body || {})) {
    if (!(k in DEFAULT_SETTINGS[section])) continue;
    // Secrets: an empty or masked value means "keep the saved one"; null clears it.
    if ((SECRET_KEYS[section] || []).includes(k)) {
      if (v === null) patch[k] = '';
      else if (typeof v === 'string' && v.trim() && !v.startsWith('••••')) patch[k] = v.trim();
      continue;
    }
    patch[k] = typeof v === 'string' && section === 'meta' ? v.trim() : v;
  }
  if (section === 'ai' && patch.mode !== undefined && !['auto', 'approve'].includes(patch.mode)) {
    throw bad('AI reply mode must be "auto" or "approve".');
  }
  let metaVerification = null;
  if (section === 'meta') {
    const current = getSettings('meta');
    const next = { ...current, ...patch };
    const hasCredentialAttempt = Boolean(next.enabled || patch.phoneNumberId || patch.accessToken || patch.wabaId);
    if (hasCredentialAttempt) {
      metaVerification = await verifyMetaCredentials(next);
    }
    if (next.enabled && !patch.verifyToken && !current.verifyToken) {
      patch.verifyToken = crypto.randomBytes(12).toString('hex');
    }
  }
  saveSettings(section, patch);
  logActivity('settings.updated', `Settings updated: ${section}`, { userId: req.user.id });
  res.json({ ok: true, ...(metaVerification ? { phone: metaVerification.phone } : {}) });
});

// ---------------- engine status ----------------
export const engineRoutes = Router();
engineRoutes.get('/', async (req, res) => {
  let health = null;
  let current = null;
  try {
    health = await engine.health();
    current = await engine.currentEngine().catch(() => null);
  } catch (e) {
    health = { status: 'down', error: e.message };
  }
  const online = health?.status === 'ok';
  // Connection details are for the platform owner only.
  if (!req.user.isSuperAdmin) return res.json({ online, checkedAt: engineState.checkedAt });
  res.json({
    embedded: !config.useExternalEngine,
    url: config.useExternalEngine ? config.engineUrl : 'embedded://baileys',
    keySet: config.useExternalEngine ? Boolean(config.engineKey) : true,
    online,
    health,
    engineType: current?.engine || current?.type || current?.name || current || null,
    webhookUrl: hookUrl(),
    checkedAt: engineState.checkedAt,
  });
});
engineRoutes.post('/refresh', requireAdmin, async (req, res) => {
  await tick();
  res.json({ online: engineState.online, error: engineState.error });
});

// ---------------- integrations ----------------
export const integrations = Router();
integrations.use(requireAdmin);
// Webhooks receive every message and API keys reach every chat: off-limits to people with shared chats only.
integrations.use(['/webhooks', '/api-keys'], requireAllChats);

integrations.get('/webhooks', (req, res) => {
  const hooks = all('SELECT * FROM outbound_webhooks ORDER BY id DESC').map((h) => ({
    ...h,
    events: parseJson(h.events, ['*']),
    secret: undefined,
    secretHint: mask(h.secret),
  }));
  res.json({ webhooks: hooks, events: OUTBOUND_EVENTS });
});
integrations.post('/webhooks', (req, res) => {
  const { name, url, events = ['*'] } = req.body || {};
  const safeUrl = assertSafeHttpUrl(url, { label: 'Webhook URL' });
  const secret = `whsec_${crypto.randomBytes(20).toString('hex')}`;
  const info = run('INSERT INTO outbound_webhooks(name, url, events, secret) VALUES(?, ?, ?, ?)', name || 'Webhook', safeUrl, JSON.stringify(events), secret);
  res.json({ id: Number(info.lastInsertRowid), secret });
});
integrations.put('/webhooks/:id', (req, res) => {
  const { name, url, events, active } = req.body || {};
  const h = get('SELECT * FROM outbound_webhooks WHERE id = ?', req.params.id);
  if (!h) throw bad('Webhook not found.', 404);
  const safeUrl = url !== undefined ? assertSafeHttpUrl(url, { label: 'Webhook URL' }) : h.url;
  run(
    'UPDATE outbound_webhooks SET name = ?, url = ?, events = ?, active = ? WHERE id = ?',
    name ?? h.name,
    safeUrl,
    events ? JSON.stringify(events) : h.events,
    active === undefined ? h.active : active ? 1 : 0,
    h.id,
  );
  res.json({ ok: true });
});
integrations.delete('/webhooks/:id', (req, res) => {
  run('DELETE FROM outbound_webhooks WHERE id = ?', req.params.id);
  res.json({ ok: true });
});
integrations.post('/webhooks/:id/test', async (req, res) => {
  const h = get('SELECT * FROM outbound_webhooks WHERE id = ?', req.params.id);
  if (!h) throw bad('Webhook not found.', 404);
  res.json(await testOutbound(h));
});

integrations.get('/api-keys', (req, res) => {
  res.json({ keys: all('SELECT id, name, prefix, scope, last_used_at, revoked, created_at FROM api_keys ORDER BY id DESC') });
});
integrations.post('/api-keys', (req, res) => {
  const name = String(req.body?.name || '').trim() || 'API key';
  const { key, prefix, hash } = createApiKey();
  run('INSERT INTO api_keys(name, prefix, key_hash) VALUES(?, ?, ?)', name, prefix, hash);
  indexApiKey(hash, currentWorkspaceId());
  logActivity('apikey.created', `API key "${name}" created`, { userId: req.user.id });
  res.json({ key, prefix });
});
integrations.post('/api-keys/:id/revoke', (req, res) => {
  run('UPDATE api_keys SET revoked = 1 WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

integrations.get('/meta/status', async (req, res) => {
  const c = metaConfig();
  if (!c.phoneNumberId || !c.accessToken) return res.json({ connected: false, reason: 'Add the Phone Number ID and access token.' });
  try {
    res.json({ connected: true, phone: await metaPhoneInfo() });
  } catch (e) {
    res.json({ connected: false, reason: e.message });
  }
});
integrations.post('/meta/test', async (req, res) => {
  const saved = metaConfig();
  const body = req.body || {};
  const token = typeof body.accessToken === 'string' && body.accessToken.trim() && !body.accessToken.startsWith('••••')
    ? body.accessToken.trim()
    : saved.accessToken;
  const candidate = {
    phoneNumberId: body.phoneNumberId !== undefined ? body.phoneNumberId : saved.phoneNumberId,
    wabaId: body.wabaId !== undefined ? body.wabaId : saved.wabaId,
    accessToken: token,
    graphVersion: body.graphVersion || saved.graphVersion,
  };
  try {
    const out = await verifyMetaCredentials(candidate);
    res.json({ connected: true, phone: out.phone });
  } catch (e) {
    res.json({ connected: false, reason: e.message });
  }
});
integrations.get('/meta/templates', async (req, res) => {
  res.json({ templates: await metaTemplates() });
});

// ---------------- team ----------------
// People live in the platform database (one sign-in across the platform); the owner manages them.
export const team = Router();
const memberView = (a, shared) => ({
  id: a.id,
  name: a.name,
  email: a.email,
  role: a.role,
  chatScope: a.role === 'owner' ? 'all' : a.chat_scope,
  active: a.active,
  last_login: a.last_login,
  created_at: a.created_at,
  sharedChats: shared ?? 0,
});

team.get('/', (req, res) => {
  const people = workspaceAccounts(currentWorkspaceId());
  // Only the owner sees emails, roles and sharing; everyone else gets names for assignee labels.
  if (!isOwner(req.user)) return res.json({ users: people.map((a) => ({ id: a.id, name: a.name, role: a.role, active: a.active })) });
  const counts = Object.fromEntries(all('SELECT user_id, COUNT(*) AS n FROM conversation_access GROUP BY user_id').map((r) => [r.user_id, r.n]));
  res.json({ users: people.map((a) => memberView(a, counts[a.id])) });
});

team.post('/', requireOwner, (req, res) => {
  const { name, email, password, role = 'agent', chatScope = 'selected' } = req.body || {};
  if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '')) throw bad('Enter a name and a valid email.');
  if (!password || password.length < 8) throw bad('Password must be at least 8 characters.');
  if (findAccountByEmail(email)) throw bad('This email already has an account.', 409);
  const acc = createAccount({
    workspaceId: currentWorkspaceId(),
    name,
    email,
    password,
    role: role === 'admin' ? 'admin' : 'agent',
    chatScope: chatScope === 'all' ? 'all' : 'selected',
  });
  logActivity('team.added', `${acc.name} joined the team as ${acc.role}`, { userId: req.user.id });
  res.json({ ok: true, id: acc.id });
});

function teamMember(id) {
  const acc = getAccount(Number(id));
  if (!acc || acc.workspace_id !== currentWorkspaceId()) throw bad('User not found.', 404);
  return acc;
}

team.put('/:id', requireOwner, (req, res) => {
  const { role, active, password, name, chatScope } = req.body || {};
  const u = teamMember(req.params.id);
  if (u.role === 'owner' && (role !== undefined || active === false)) throw bad('The owner stays owner and active.');
  if (password !== undefined && String(password).length < 8) throw bad('Password must be at least 8 characters.');
  updateAccount(u.id, {
    name: name || undefined,
    role: role === undefined || u.role === 'owner' ? undefined : role === 'admin' ? 'admin' : 'agent',
    chatScope: chatScope === undefined || u.role === 'owner' ? undefined : chatScope,
    active: active === undefined ? undefined : Boolean(active),
    password: password || undefined,
  });
  // Role, chat access, password and on/off all change what this person's open tabs may receive.
  if (chatScope !== undefined || role !== undefined || active !== undefined || password !== undefined) {
    chatSharingChanged(currentWorkspaceId());
    broadcast('access', { userIds: [u.id] });
  }
  res.json({ ok: true });
});

team.delete('/:id', requireOwner, (req, res) => {
  const u = teamMember(req.params.id);
  if (u.id === req.user.id || u.role === 'owner') throw bad('The owner cannot be removed.');
  deleteAccount(u.id);
  chatSharingChanged(currentWorkspaceId());
  logActivity('team.removed', `${u.name} was removed from the team`, { level: 'warn', userId: req.user.id });
  res.json({ ok: true });
});

// The chats shared with one member, and replacing that list (owner only).
team.get('/:id/chats', requireOwner, (req, res) => {
  const u = teamMember(req.params.id);
  const rows = all(
    `SELECT c.id, c.name, c.phone, c.last_message, c.last_at, (a.user_id IS NOT NULL) AS shared
       FROM conversations c LEFT JOIN conversation_access a ON a.conversation_id = c.id AND a.user_id = ?
      WHERE c.is_group = 0 OR a.user_id IS NOT NULL
      ORDER BY shared DESC, COALESCE(c.last_at, c.created_at) DESC LIMIT 300`,
    u.id,
  );
  res.json({ member: memberView(u), chats: rows.map((c) => ({ ...c, shared: Boolean(c.shared) })) });
});

team.put('/:id/chats', requireOwner, (req, res) => {
  const u = teamMember(req.params.id);
  if (u.role === 'owner') throw bad('The owner already sees every chat.');
  const ids = [...new Set((Array.isArray(req.body?.conversationIds) ? req.body.conversationIds : []).map(Number).filter(Boolean))];
  const existing = new Set(all('SELECT id FROM conversations').map((c) => c.id));
  tx(() => {
    run('DELETE FROM conversation_access WHERE user_id = ?', u.id);
    for (const id of ids) if (existing.has(id)) run('INSERT INTO conversation_access(conversation_id, user_id, granted_by) VALUES(?, ?, ?)', id, u.id, req.user.id);
  });
  chatSharingChanged(currentWorkspaceId());
  broadcast('access', { userIds: [u.id] });
  logActivity('team.chats', `${ids.length} chat${ids.length === 1 ? '' : 's'} shared with ${u.name}`, { userId: req.user.id });
  res.json({ ok: true, shared: ids.filter((id) => existing.has(id)).length });
});

// ---------------- activity ----------------
export const activity = Router();
activity.get('/', (req, res) => {
  const { level, limit = 100 } = req.query;
  const rows = level
    ? all('SELECT a.*, u.name AS user_name FROM activity a LEFT JOIN users u ON u.id = a.user_id WHERE level = ? ORDER BY a.id DESC LIMIT ?', level, Number(limit))
    : all('SELECT a.*, u.name AS user_name FROM activity a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ?', Number(limit));
  res.json({ activity: rows.map((a) => ({ ...a, meta: parseJson(a.meta, null) })) });
});

// ---------------- API explorer (full engine access) ----------------
// Full engine access reaches every workspace's numbers, so it is for the platform owner only.
export const explorer = Router();
explorer.use((req, res, next) => (req.user?.isSuperAdmin && !req.user?.viewing ? next() : res.status(403).json({ error: 'Super admin only.', code: 'FORBIDDEN' })));
explorer.get('/spec', async (req, res) => {
  const out = await request('GET', '/api/docs-json', { raw: true });
  if (out.status !== 200 || typeof out.data !== 'object') {
    return res.json({ endpoints: [], note: 'Engine API docs are disabled. Set ENABLE_SWAGGER=true on the engine to list endpoints here.' });
  }
  const endpoints = [];
  for (const [path, ops] of Object.entries(out.data.paths || {})) {
    for (const [method, op] of Object.entries(ops)) {
      if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
      const ref = op.requestBody?.content?.['application/json']?.schema?.$ref?.split('/').pop();
      const schema = ref ? out.data.components?.schemas?.[ref] : null;
      const example = {};
      for (const [k, v] of Object.entries(schema?.properties || {})) {
        if (!(schema.required || []).includes(k)) continue;
        example[k] = v.example ?? (v.type === 'number' ? 0 : v.type === 'boolean' ? false : v.type === 'array' ? [] : '');
      }
      endpoints.push({
        method: method.toUpperCase(),
        path,
        summary: op.summary || '',
        tag: op.tags?.[0] || 'Other',
        example: ref ? example : null,
      });
    }
  }
  res.json({ endpoints });
});
explorer.post('/', async (req, res) => {
  const { method = 'GET', path = '', body, query } = req.body || {};
  if (!String(path).startsWith('/api/')) throw bad('Path must start with /api/');
  const started = Date.now();
  const out = await request(String(method).toUpperCase(), path, {
    body: ['GET', 'DELETE'].includes(String(method).toUpperCase()) ? undefined : body,
    query,
    raw: true,
    timeoutMs: 60000,
  });
  res.json({ ...out, ms: Date.now() - started });
});
