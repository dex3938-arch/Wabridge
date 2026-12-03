import { all } from '../db.js';
import { currentWorkspaceId } from '../context.js';
import { seesAllChats, isAdminLike } from '../access.js';
import { getAccount, getWorkspace } from '../platform.js';

// Server-Sent Events hub: pushes live updates (new messages, session status, campaign progress)
// to signed-in dashboard tabs. An event only reaches tabs of the workspace it happened in, and an
// event about a chat only reaches people allowed to see that chat.
const clients = new Set();
// Bumped whenever chat sharing changes in a workspace, so open tabs reload their allowed chats.
const aclVersion = new Map();

export function sseHandler(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`retry: 3000\nevent: hello\ndata: {"ok":true}\n\n`);
  const client = { res, user: req.user, wsId: req.wsId, allSeeing: seesAllChats(req.user), allowed: null, version: -1 };
  clients.add(client);
  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(ping);
      clients.delete(client);
    }
  }, 25000);
  ping.unref?.();
  // `res` closes when the browser goes away (req 'close' fires as soon as the GET body is read).
  res.on('close', () => {
    clearInterval(ping);
    clients.delete(client);
  });
}

export function chatSharingChanged(wsId) {
  aclVersion.set(wsId, (aclVersion.get(wsId) || 0) + 1);
}

function conversationOf(event, data) {
  if (!data || typeof data !== 'object') return null;
  if (data.conversationId) return Number(data.conversationId);
  if (data.conversation?.id) return Number(data.conversation.id);
  if ((event === 'conversation' || event === 'conversation.deleted') && data.id) return Number(data.id);
  return null;
}

// Events that are not about one chat: number and engine status reach everyone in the workspace; the
// rest (campaign progress, which carries the campaign text) only the owner and admins.
const FOR_EVERYONE = new Set(['session', 'engine', 'access']);

// After any sharing, role or on/off change in the workspace, re-read who this tab belongs to. A tab
// of someone removed or switched off is closed; a narrowed role or chat access applies at once.
function refreshClient(client) {
  const version = aclVersion.get(client.wsId) || 0;
  if (client.version === version) return true;
  client.version = version;
  if (!client.user.viewing) {
    const acc = getAccount(client.user.id);
    const ws = acc ? getWorkspace(client.wsId) : null;
    if (!acc || !acc.active || acc.workspace_id !== client.wsId || ws?.status !== 'active') {
      clients.delete(client);
      client.res.end();
      return false;
    }
    client.user = { ...client.user, role: acc.role, chatScope: acc.chat_scope };
  } else {
    const ws = getWorkspace(client.wsId);
    if (!ws || ws.status !== 'active') {
      clients.delete(client);
      client.res.end();
      return false;
    }
  }
  client.allSeeing = seesAllChats(client.user);
  client.allowed = client.allSeeing
    ? null
    : new Set(all('SELECT conversation_id FROM conversation_access WHERE user_id = ?', client.user.id).map((r) => r.conversation_id));
  return true;
}

function mayReceive(client, event, convId) {
  if (!refreshClient(client)) return false;
  if (convId == null) return FOR_EVERYONE.has(event) || isAdminLike(client.user);
  return client.allSeeing || client.allowed.has(convId);
}

function redactForViewer(event, data) {
  if (!data || typeof data !== 'object') return data;
  if (event === 'conversation') {
    return { ...data, last_message: data.last_message ? '••••••••••••••••' : data.last_message };
  }
  if (event === 'message') {
    return {
      ...data,
      message: data.message
        ? {
            ...data.message,
            body: data.message.body ? '••••••••••••••••••••••••' : data.message.body,
            media_path: null,
            media_name: data.message.media_name ? '••••••••' : null,
            media_mime: null,
            error: null,
            redacted: true,
          }
        : data.message,
      conversation: data.conversation
        ? { ...data.conversation, last_message: data.conversation.last_message ? '••••••••••••••••' : data.conversation.last_message }
        : data.conversation,
    };
  }
  return data;
}

/** Send to the current workspace's tabs (or to everyone for engine-wide events with no workspace). */
export function broadcast(event, data) {
  const wsId = currentWorkspaceId();
  const convId = conversationOf(event, data);
  const isSessionQr = event === 'session' && data && typeof data === 'object' && 'qrCode' in data;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let safePayload = null;
  let viewerPayload = null;
  for (const c of clients) {
    if (wsId && c.wsId !== wsId) continue;
    try {
      if (wsId && !mayReceive(c, event, convId)) continue;
      let out = payload;
      if (c.user?.viewing && (event === 'message' || event === 'conversation')) {
        if (!viewerPayload) {
          viewerPayload = `event: ${event}\ndata: ${JSON.stringify(redactForViewer(event, data))}\n\n`;
        }
        out = viewerPayload;
      } else if (isSessionQr && !isAdminLike(c.user)) {
        if (!safePayload) {
          const { qrCode: _drop, ...rest } = data;
          safePayload = `event: ${event}\ndata: ${JSON.stringify(rest)}\n\n`;
        }
        out = safePayload;
      }
      c.res.write(out);
    } catch {
      clients.delete(c);
    }
  }
}
