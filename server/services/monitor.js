import { config } from '../config.js';
import { get, run, nowIso, logActivity, housekeeping } from '../db.js';
import { withWorkspace } from '../context.js';
import { engineWebhookSecret, sessionWorkspace, forEachWorkspace, platformHousekeeping, audit } from '../platform.js';
import { engine } from './engine.js';
import { broadcast } from './events.js';
import { emitOutbound } from './outbound.js';

// Keeps WaBridge in sync with the engine: health, number status changes, and makes sure every
// number delivers its events to WaBridge's webhook receiver. A number's status changes are shown
// only in the workspace that owns it.

export const ENGINE_EVENTS = [
  'message.received',
  'message.sent',
  'message.ack',
  'message.failed',
  'session.status',
  'session.authenticated',
  'session.disconnected',
];

export const engineState = { online: false, error: null, checkedAt: null, sessions: [] };
const lastStatus = new Map();
const hooked = new Set();

export const hookUrl = () => `${config.engineCallbackUrl}/hooks/engine`;

export async function ensureWebhook(sessionId, force = false) {
  if (hooked.has(sessionId) && !force) return;
  const url = hookUrl();
  const secret = engineWebhookSecret();
  const body = { url, events: ENGINE_EVENTS, secret, retryCount: 3 };
  const hooks = await engine.listWebhooks(sessionId);
  // Ours is any webhook pointing at this server's /hooks/ path, including the older receiver path,
  // so moving it never leaves a second webhook delivering every event twice.
  const mine = (hooks || []).find((h) => h.url === url) || (hooks || []).find((h) => String(h.url).startsWith(`${config.engineCallbackUrl}/hooks/`));
  let id;
  if (mine) {
    await engine.updateWebhook(sessionId, mine.id, { ...body, active: true });
    id = mine.id;
  } else {
    const created = await engine.createWebhook(sessionId, body);
    id = created?.id;
  }
  const wsId = sessionWorkspace(sessionId);
  if (wsId) withWorkspace(wsId, () => run('UPDATE numbers SET webhook_id = ? WHERE session_id = ?', id || null, sessionId));
  hooked.add(sessionId);
}

export function forgetSession(sessionId) {
  hooked.delete(sessionId);
  lastStatus.delete(sessionId);
}

function trackNumber(s) {
  const row = get('SELECT * FROM numbers WHERE session_id = ?', s.id);
  if (!row) run('INSERT INTO numbers(session_id, label) VALUES(?, ?)', s.id, s.name);
  if (s.status === 'ready' && !(row && row.warmup_started_at)) {
    run('UPDATE numbers SET warmup_started_at = ? WHERE session_id = ?', s.connectedAt || nowIso(), s.id);
  }
}

function statusChanged(s, prev) {
  broadcast('session', { sessionId: s.id, status: s.status, phone: s.phone, pushName: s.pushName });
  emitOutbound('session.status', { sessionId: s.id, status: s.status, phone: s.phone });
  if (s.status === 'ready') logActivity('session.ready', `${s.name} (${s.phone || ''}) is connected`, { meta: { sessionId: s.id } });
  if (['disconnected', 'failed', 'action_required'].includes(s.status)) {
    logActivity('session.down', `${s.name} is ${s.status.replace('_', ' ')}${s.lastError ? `: ${s.lastError}` : ''}`, {
      level: 'error',
      meta: { sessionId: s.id },
    });
  }
  void prev;
}

export async function tick() {
  let sessions;
  try {
    sessions = await engine.listSessions();
    if (!engineState.online) {
      engineState.online = true;
      engineState.error = null;
      broadcast('engine', { online: true });
      audit('engine.online', 'WhatsApp engine is reachable');
    }
  } catch (e) {
    if (engineState.online || engineState.error !== e.message) {
      engineState.online = false;
      engineState.error = e.message;
      // The reason (it can name the engine's internal address) stays in the super admin's audit log.
      broadcast('engine', { online: false });
      audit('engine.offline', e.message, { level: 'error' });
    }
    engineState.checkedAt = nowIso();
    return;
  }
  engineState.checkedAt = nowIso();
  engineState.sessions = sessions;
  for (const s of sessions) {
    const wsId = sessionWorkspace(s.id);
    const prev = lastStatus.get(s.id);
    if (wsId) {
      withWorkspace(wsId, () => {
        trackNumber(s);
        if (prev !== undefined && prev !== s.status) statusChanged(s, prev);
      });
    }
    lastStatus.set(s.id, s.status);
    ensureWebhook(s.id).catch((e) => {
      if (!hooked.has(`err:${s.id}`)) {
        hooked.add(`err:${s.id}`);
        audit('webhook.error', `Could not register the event webhook for ${s.name}: ${e.message}`, { level: 'warn' });
      }
    });
  }
}

/** Engine sessions that belong to the current workspace (from the last poll). */
export const workspaceSessions = (ownedIds) => (engineState.sessions || []).filter((s) => ownedIds.includes(s.id));

export function startMonitor() {
  void tick().catch(() => {});
  setInterval(() => void tick().catch(() => {}), 10000).unref();
  setInterval(() => {
    try {
      forEachWorkspace(() => housekeeping());
      platformHousekeeping();
    } catch (e) {
      console.warn('[Monitor] Housekeeping error:', e?.message || e);
    }
  }, 6 * 60 * 60 * 1000).unref();
}
