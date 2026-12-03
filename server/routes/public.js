import { Router } from 'express';
import { all, get, run, parseJson } from '../db.js';
import { requireApiKey } from '../auth.js';
import { request, engine } from '../services/engine.js';
import { engineState } from '../services/monitor.js';
import { sendMessage, upsertContact } from '../services/messaging.js';
import { metaReady, META_SESSION, metaSendTemplate } from '../services/meta.js';
import { normalizePhone, personalise, assertSafeHttpUrl } from '../services/text.js';
import { currentWorkspaceId } from '../context.js';
import { workspaceSessionIds } from '../platform.js';

// Public REST API for your own apps (CRM, website, n8n, …). Auth: X-WaBridge-Key header.
const r = Router();
r.use(requireApiKey);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

// This key's workspace only: its own linked numbers.
const ownSessions = (sessions = engineState.sessions) => {
  const own = new Set(workspaceSessionIds(currentWorkspaceId()));
  return (sessions || []).filter((s) => own.has(s.id));
};

async function liveOwnSessions() {
  try {
    const fresh = await engine.listSessions();
    if (Array.isArray(fresh)) engineState.sessions = fresh;
    return ownSessions(fresh);
  } catch {
    return ownSessions();
  }
}

async function pickSession(numberId, channel) {
  if (channel === 'meta') {
    if (!metaReady()) throw bad('The official Meta channel is not configured.', 409);
    return META_SESSION;
  }
  let sessions = ownSessions();
  const findTarget = (list) => {
    if (numberId) {
      const s = list.find((x) => x.id === numberId || x.name === numberId);
      if (!s) return { missing: true };
      if (s.status === 'ready') return { id: s.id };
      if (channel !== 'auto') return { notReady: s };
    }
    const ready = list.find((x) => x.status === 'ready');
    return ready ? { id: ready.id } : {};
  };

  let hit = findTarget(sessions);
  if (hit.id) return hit.id;

  // Engine monitor caches every 10s; refresh live before refusing with 409/404.
  sessions = await liveOwnSessions();
  hit = findTarget(sessions);
  if (hit.id) return hit.id;
  if (hit.missing) throw bad('Unknown numberId.', 404);
  if (hit.notReady) throw bad(`Number "${hit.notReady.name}" is ${hit.notReady.status}.`, 409);

  if ((channel === 'auto' || !channel) && metaReady()) return META_SESSION;
  const statuses = sessions.map((s) => `${s.name}: ${s.status}`).join(', ');
  throw bad(
    sessions.length ? `No connected WhatsApp number is available (${statuses}).` : 'No connected WhatsApp number is available.',
    409,
  );
}

r.get('/numbers', async (req, res) => {
  res.json({
    numbers: (await liveOwnSessions()).map((s) => ({ id: s.id, name: s.name, status: s.status, phone: s.phone })),
    officialChannel: metaReady(),
  });
});

r.post('/messages', async (req, res) => {
  const { to, text, media, numberId, channel = 'auto', name } = req.body || {};
  const phone = normalizePhone(to);
  if (!phone) throw bad('"to" must be a phone number with country code.');
  if (!text && !media) throw bad('Send "text" or "media".');
  const sessionId = await pickSession(numberId, channel);
  const m = media
    ? {
        kind: media.type || media.kind || 'image',
        url: media.url ? assertSafeHttpUrl(media.url, { label: 'media.url' }) : undefined,
        base64: media.base64,
        mimetype: media.mimetype,
        filename: media.filename,
        caption: media.caption || text,
      }
    : undefined;
  const out = await sendMessage({ sessionId, phone, text, media: m, name, author: 'api' });
  res.status(201).json({
    id: out.message.id,
    waId: out.message.wa_id,
    status: out.message.status,
    numberId: sessionId,
    conversationId: out.conversation.id,
  });
});

r.post('/messages/template', async (req, res) => {
  const { to, templateId, templateName, variables = {}, numberId, language, params } = req.body || {};
  const phone = normalizePhone(to);
  if (!phone) throw bad('"to" must be a phone number with country code.');
  const contact = get('SELECT * FROM contacts WHERE phone = ?', phone) || { phone };
  const vars = { ...contact, fields: { ...parseJson(contact.fields, {}), ...variables } };
  if (templateName && !templateId && req.body.channel === 'meta') {
    if (contact.opted_out) throw bad(`${contact.name || contact.phone} opted out (sent STOP).`, 409);
    const out = await metaSendTemplate(phone, templateName, language || 'en', (params || []).map((p) => personalise(p, vars)));
    return res.status(201).json({ waId: out.messageId, numberId: META_SESSION });
  }
  const t = templateId
    ? get('SELECT * FROM templates WHERE id = ?', templateId)
    : get('SELECT * FROM templates WHERE name = ? COLLATE NOCASE', templateName || '');
  if (!t) throw bad('Template not found.', 404);
  const sessionId = await pickSession(numberId, 'auto');
  const out = await sendMessage({ sessionId, phone, text: personalise(t.body, vars), author: 'api' });
  res.status(201).json({ id: out.message.id, waId: out.message.wa_id, status: out.message.status, numberId: sessionId });
});

r.get('/messages/:id', (req, res) => {
  const m = get('SELECT id, wa_id, direction, type, body, status, error, created_at FROM messages WHERE id = ?', req.params.id);
  if (!m) throw bad('Message not found.', 404);
  res.json(m);
});

r.post('/contacts', (req, res) => {
  const { phone, name, email, tags, optedIn } = req.body || {};
  const p = normalizePhone(phone);
  if (!p) throw bad('Invalid phone.');
  const c = upsertContact(p, name, 'api');
  if (email) run('UPDATE contacts SET email = ? WHERE id = ?', email, c.id);
  if (Array.isArray(tags)) {
    const merged = [...new Set([...parseJson(c.tags, []), ...tags.map(String)])];
    run('UPDATE contacts SET tags = ? WHERE id = ?', JSON.stringify(merged), c.id);
  }
  if (optedIn !== undefined) run('UPDATE contacts SET opted_in = ?, opted_out = CASE WHEN ? THEN 0 ELSE opted_out END WHERE id = ?', optedIn ? 1 : 0, optedIn ? 1 : 0, c.id);
  const row = get('SELECT * FROM contacts WHERE id = ?', c.id);
  res.json({ ...row, tags: parseJson(row.tags, []), fields: parseJson(row.fields, {}) });
});

r.get('/conversations', (req, res) => {
  const phone = normalizePhone(req.query.phone);
  const rows = phone
    ? all('SELECT * FROM conversations WHERE phone = ? ORDER BY last_at DESC', phone)
    : all('SELECT * FROM conversations ORDER BY last_at DESC LIMIT 50');
  res.json({ conversations: rows });
});

// Engine passthrough for this workspace's own numbers: /api/v1/engine/sessions/<own id>/<anything>
// → engine /api/sessions/<own id>/<anything>. Engine-wide endpoints, other workspaces' numbers and
// webhook settings (which would redirect or stop WaBridge's own events) are refused.
r.all('/engine/*path', async (req, res) => {
  const rawParts = [].concat(req.params.path).flatMap((p) => String(p).split('/'));
  const parts = [];
  for (const p of rawParts) {
    if (!p || /[\\?#\r\n\0]/.test(p)) throw bad('Invalid engine path.', 400);
    let decoded = p;
    try { decoded = decodeURIComponent(p); } catch { throw bad('Invalid engine path.', 400); }
    if (!decoded || decoded === '.' || decoded === '..' || p === '.' || p === '..' || /[\\/?#\r\n\0]/.test(decoded)) {
      throw bad('Invalid engine path.', 400);
    }
    parts.push(encodeURIComponent(decoded));
  }
  const sub = parts.join('/');
  const [first, sessionId, area] = rawParts.map((x) => decodeURIComponent(x));
  if (first === 'health' && req.method === 'GET' && parts.length === 1) {
    const out = await request('GET', '/api/health', { raw: true, timeoutMs: 10000 });
    return res.status(out.status).json(out.data);
  }
  if (first !== 'sessions' || !sessionId || !workspaceSessionIds(currentWorkspaceId()).includes(sessionId)) {
    throw bad('Only your own numbers are reachable here: /api/v1/engine/sessions/<numberId>/…', 403);
  }
  if (String(area || '').toLowerCase() === 'webhooks') {
    throw bad('Webhooks are managed by WaBridge. Use Integrations → Webhooks instead.', 403);
  }
  const out = await request(req.method, `/api/${sub}`, {
    body: ['GET', 'HEAD', 'DELETE'].includes(req.method) ? undefined : req.body,
    query: req.query,
    raw: true,
    timeoutMs: 120000,
  });
  res.status(out.status).json(out.data);
});

export default r;
