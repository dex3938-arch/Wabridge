import { all, get } from './db.js';

// Who may do what inside a workspace.
//   owner  — everything, and the only one who shares chats with the team.
//   admin  — numbers, contacts, campaigns, automations, settings; the inbox shows only the chats the
//            owner shared, unless the owner gave them "all chats".
//   agent  — only the chats the owner shared (plus templates to reply with).
// A super admin looking at someone else's workspace sees everything, read-only.

const fail = (msg, status, code) => Object.assign(new Error(msg), { status, code });

export const isOwner = (u) => u?.role === 'owner' && !u?.viewing;
export const isAdminLike = (u) => Boolean(u?.viewing) || u?.role === 'owner' || u?.role === 'admin';
export const seesAllChats = (u) => Boolean(u?.viewing) || u?.role === 'owner' || u?.chatScope === 'all';
/** API keys act for the whole workspace. */
export const apiActor = { role: 'owner', chatScope: 'all', api: true };

export function requireAdmin(req, res, next) {
  if (!isAdminLike(req.user)) return res.status(403).json({ error: 'Only the owner or an admin can do this.', code: 'FORBIDDEN' });
  next();
}
/** API keys and outgoing webhooks can read every chat, so only people who already see every chat
 *  (the owner, or an admin given "All chats") may manage them. */
export function requireAllChats(req, res, next) {
  if (!isAdminLike(req.user) || !seesAllChats(req.user)) {
    return res.status(403).json({ error: 'Only the owner, or an admin who sees all chats, can manage API keys and webhooks, because they can read every chat.', code: 'ALL_CHATS_ONLY' });
  }
  next();
}
export function requireOwner(req, res, next) {
  if (!isOwner(req.user)) return res.status(403).json({ error: 'Only the workspace owner can do this.', code: 'FORBIDDEN' });
  next();
}

/** Conversation ids this person may open, or null when they see every chat. */
export function allowedConversationIds(user) {
  if (seesAllChats(user)) return null;
  return new Set(all('SELECT conversation_id FROM conversation_access WHERE user_id = ?', user.id).map((r) => r.conversation_id));
}

export function canSeeConversation(user, conversationId) {
  if (seesAllChats(user)) return true;
  return Boolean(get('SELECT 1 FROM conversation_access WHERE user_id = ? AND conversation_id = ?', user.id, Number(conversationId)));
}

/** 404 rather than 403, so a member cannot even learn that a chat exists. */
export function assertConversation(user, conversationId) {
  if (!canSeeConversation(user, conversationId)) throw fail('Conversation not found.', 404, 'NOT_FOUND');
}
