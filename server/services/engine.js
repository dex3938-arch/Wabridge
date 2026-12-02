import { config } from '../config.js';
import { all } from '../db.js';
import { withWorkspace } from '../context.js';
import { forEachWorkspace, sessionWorkspace } from '../platform.js';
import * as baileys from './baileys.js';

// Unified WhatsApp engine client: uses an external HTTP engine when ENGINE_URL (or
// USE_EXTERNAL_ENGINE=true) is set, and falls back to the embedded Baileys engine otherwise.

export class EngineError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function errorMessage(body, status) {
  if (!body) return `Engine returned HTTP ${status}`;
  const m = body.message;
  if (Array.isArray(m)) return m.join('; ');
  return m || body.error || `Engine returned HTTP ${status}`;
}

function embeddedListSessions() {
  const seen = new Map();
  forEachWorkspace(() => {
    for (const row of all('SELECT session_id, label, warmup_started_at FROM numbers')) {
      if (!row.session_id || row.session_id === 'meta-cloud') continue;
      const active = baileys.activeSessions.get(row.session_id);
      seen.set(row.session_id, {
        id: row.session_id,
        name: row.label || row.session_id.replace(/^sess-w\d+-/, ''),
        status: active?.status || 'stopped',
        phone: active?.phone || null,
        pushName: active?.pushName || null,
        connectedAt: active?.connectedAt || row.warmup_started_at || null,
        lastError: active?.lastError || null,
      });
    }
  });
  for (const [id, active] of baileys.activeSessions.entries()) {
    if (!seen.has(id)) {
      seen.set(id, {
        id,
        name: active.name || id,
        status: active.status || 'stopped',
        phone: active.phone || null,
        pushName: active.pushName || null,
        connectedAt: active.connectedAt || null,
        lastError: active.lastError || null,
      });
    }
  }
  return [...seen.values()];
}

function embeddedGetSession(id) {
  const active = baileys.activeSessions.get(id);
  if (active) {
    return {
      id,
      name: active.name || id,
      status: active.status,
      phone: active.phone,
      pushName: active.pushName,
      connectedAt: active.connectedAt,
      lastError: active.lastError || null,
    };
  }
  const found = embeddedListSessions().find((s) => s.id === id);
  return found || { id, name: id, status: 'stopped', phone: null };
}

export async function request(method, path, { body, query, timeoutMs = 30000, raw = false } = {}) {
  if (!config.useExternalEngine) {
    const clean = path.split('?')[0];
    if (clean === '/api/health') {
      const out = { status: 'ok', engine: 'baileys-embedded', activeSessions: baileys.activeSessions.size };
      return raw ? { status: 200, headers: {}, data: out } : out;
    }
    if (clean === '/api/docs-json') {
      return raw
        ? {
            status: 200,
            headers: {},
            data: {
              paths: {
                '/api/health': { get: { summary: 'Embedded engine health', tags: ['Engine'] } },
                '/api/sessions': { get: { summary: 'List all workspace numbers', tags: ['Sessions'] } },
                '/api/sessions/{sessionId}/chats': { get: { summary: 'List chats from SQLite', tags: ['Sessions'] } },
                '/api/sessions/{sessionId}/groups': { get: { summary: 'List WhatsApp groups', tags: ['Sessions'] } },
              },
            },
          }
        : {};
    }
    if (clean === '/api/sessions' && method === 'GET') {
      const out = embeddedListSessions();
      return raw ? { status: 200, headers: {}, data: out } : out;
    }
    const m = clean.match(/^\/api\/sessions\/([^/]+)(?:\/(.*))?$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const rest = m[2] || '';
      if (!rest && method === 'GET') {
        const out = embeddedGetSession(id);
        return raw ? { status: 200, headers: {}, data: out } : out;
      }
      if (rest === 'chats' && method === 'GET') {
        const out = await baileys.chats(id, Number(query?.limit) || 50);
        return raw ? { status: 200, headers: {}, data: out } : out;
      }
      if (rest === 'groups' && method === 'GET') {
        const out = await baileys.groups(id);
        return raw ? { status: 200, headers: {}, data: out } : out;
      }
      if (rest === 'qr' && method === 'GET') {
        const out = await baileys.getQr(id);
        return raw ? { status: 200, headers: {}, data: out } : out;
      }
      if (rest === 'messages/send-text' && method === 'POST') {
        const out = await baileys.sendMessageBaileys(id, body?.chatId, { text: body?.text });
        return raw ? { status: 201, headers: {}, data: out } : out;
      }
    }
    const notSupported = { error: `Embedded Baileys does not expose REST path "${clean}".` };
    if (raw) return { status: 501, headers: {}, data: notSupported };
    throw new EngineError(notSupported.error, 501, notSupported);
  }

  const url = new URL(config.engineUrl + (path.startsWith('/') ? path : `/${path}`));
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const headers = { Accept: 'application/json' };
  if (config.engineKey) headers['X-API-Key'] = config.engineKey;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const reason = e?.name === 'TimeoutError' ? 'timed out' : 'is not reachable';
    throw new EngineError(`WhatsApp engine ${reason} at ${config.engineUrl}`, 503, null);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (raw) return { status: res.status, headers: Object.fromEntries(res.headers), data };
  if (!res.ok) throw new EngineError(errorMessage(data, res.status), res.status, data);
  return data;
}

const enc = encodeURIComponent;
const ext = () => config.useExternalEngine;

export const engine = {
  health: () => (ext() ? request('GET', '/api/health', { timeoutMs: 5000 }) : Promise.resolve({ status: 'ok', engine: 'baileys-embedded' })),
  listSessions: () => (ext() ? request('GET', '/api/sessions') : Promise.resolve(embeddedListSessions())),
  getSession: (id) => (ext() ? request('GET', `/api/sessions/${enc(id)}`) : Promise.resolve(embeddedGetSession(id))),
  createSession: (name, proxyUrl) => {
    if (ext()) return request('POST', '/api/sessions', { body: proxyUrl ? { name, proxyUrl } : { name } });
    const id = `sess-${name}`;
    return Promise.resolve({ id, name, status: 'created' });
  },
  startSession: (id) => (ext() ? request('POST', `/api/sessions/${enc(id)}/start`) : baileys.startSession(id)),
  stopSession: (id) => (ext() ? request('POST', `/api/sessions/${enc(id)}/stop`) : baileys.stopSession(id)),
  logoutSession: (id) => (ext() ? request('POST', `/api/sessions/${enc(id)}/logout`) : baileys.logoutSession(id)),
  deleteSession: (id) => (ext() ? request('DELETE', `/api/sessions/${enc(id)}`) : baileys.deleteSession(id)),
  getQr: (id) => (ext() ? request('GET', `/api/sessions/${enc(id)}/qr`, { timeoutMs: 10000 }) : baileys.getQr(id)),
  pairingCode: (id, phoneNumber) =>
    ext() ? request('POST', `/api/sessions/${enc(id)}/pairing-code`, { body: { phoneNumber } }) : baileys.pairingCode(id, phoneNumber),
  setProxy: (id, proxyUrl) =>
    ext() ? request('PATCH', `/api/sessions/${enc(id)}/proxy`, { body: { proxyUrl } }) : baileys.setProxy(id, proxyUrl),
  chats: (id, limit = 100) => {
    if (ext()) return request('GET', `/api/sessions/${enc(id)}/chats`, { query: { limit } });
    const wsId = sessionWorkspace(id);
    return wsId ? withWorkspace(wsId, () => baileys.chats(id, limit)) : baileys.chats(id, limit);
  },
  groups: (id) => (ext() ? request('GET', `/api/sessions/${enc(id)}/groups`) : baileys.groups(id)),
  storedMessages: (id, chatId, limit = 50) =>
    ext()
      ? request('GET', `/api/sessions/${enc(id)}/messages`, {
          query: { chatId, limit, orderBy: 'timestamp', direction: 'desc' },
        })
      : Promise.resolve([]),
  history: (id, chatId, limit = 50) =>
    ext() ? request('GET', `/api/sessions/${enc(id)}/messages/${enc(chatId)}/history`, { query: { limit } }) : Promise.resolve([]),
  checkNumber: (id, number) =>
    ext() ? request('GET', `/api/sessions/${enc(id)}/contacts/check/${enc(number)}`) : baileys.checkNumber(id, number),
  markRead: (id, chatId) =>
    ext() ? request('POST', `/api/sessions/${enc(id)}/chats/read`, { body: { chatId } }) : baileys.markRead(id, chatId),
  typing: (id, chatId, state = 'typing') =>
    ext() ? request('POST', `/api/sessions/${enc(id)}/chats/typing`, { body: { chatId, state } }) : baileys.typing(id, chatId, state),
  sendText: (id, body) =>
    ext()
      ? request('POST', `/api/sessions/${enc(id)}/messages/send-text`, { body })
      : baileys.sendMessageBaileys(id, body.chatId, { text: body.text }),
  sendMedia: (id, kind, body) => {
    const cleanKind = String(kind || '').toLowerCase();
    if (!['image', 'video', 'audio', 'document'].includes(cleanKind)) {
      throw new EngineError(`Unsupported media kind "${kind}".`, 400, null);
    }
    if (ext()) return request('POST', `/api/sessions/${enc(id)}/messages/send-${cleanKind}`, { body, timeoutMs: 120000 });
    return baileys.sendMessageBaileys(id, body.chatId, {
      text: body.caption || '',
      media: {
        kind: body.ptt ? 'voice' : cleanKind,
        data: body.base64 || body.url,
        mimetype: body.mimetype,
        filename: body.filename,
      },
    });
  },
  sendLocation: (id, body) =>
    ext()
      ? request('POST', `/api/sessions/${enc(id)}/messages/send-location`, { body })
      : baileys.sendMessageBaileys(id, body.chatId, { location: body }),
  sendPoll: (id, body) =>
    ext()
      ? request('POST', `/api/sessions/${enc(id)}/messages/send-poll`, { body })
      : baileys.sendMessageBaileys(id, body.chatId, { poll: body }),
  listWebhooks: (id) => (ext() ? request('GET', `/api/sessions/${enc(id)}/webhooks`) : Promise.resolve([])),
  createWebhook: (id, body) =>
    ext() ? request('POST', `/api/sessions/${enc(id)}/webhooks`, { body }) : Promise.resolve({ id: 'embedded-baileys' }),
  updateWebhook: (id, hookId, body) =>
    ext() ? request('PUT', `/api/sessions/${enc(id)}/webhooks/${enc(hookId)}`, { body }) : Promise.resolve({ id: hookId }),
  deleteWebhook: (id, hookId) =>
    ext() ? request('DELETE', `/api/sessions/${enc(id)}/webhooks/${enc(hookId)}`) : Promise.resolve({ ok: true }),
  statsOverview: () =>
    ext() ? request('GET', '/api/stats/overview') : Promise.resolve({ engine: 'baileys-embedded', activeSessions: baileys.activeSessions.size }),
  currentEngine: () =>
    ext() ? request('GET', '/api/infra/engines/current') : Promise.resolve({ engine: 'baileys-embedded' }),
};
