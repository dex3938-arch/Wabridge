import { Router } from 'express';
import { all, get, parseJson, getSettings } from '../db.js';
import { withWorkspace } from '../context.js';
import { issueSession } from '../auth.js';
import { config } from '../config.js';
import { engineState } from '../services/monitor.js';
import { chatSharingChanged } from '../services/events.js';
import {
  pall,
  pget,
  listWorkspaces,
  getWorkspace,
  createWorkspace,
  setWorkspaceStatus,
  createAccount,
  findAccountByEmail,
  getAccount,
  updateAccount,
  workspaceAccounts,
  workspaceSessionIds,
  allSessionOwners,
  assignSession,
  platformSetting,
  setPlatformSetting,
  audit,
  prun,
} from '../platform.js';

// Super admin portal API: every workspace on this server, its activity, and the platform settings.
// Mounted behind requireSuperAdmin. Workspace numbers are read inside each workspace's own context.
const r = Router();
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const today = "strftime('%Y-%m-%dT00:00:00Z','now')";

function sessionsOf(wsId) {
  const ids = new Set(workspaceSessionIds(wsId));
  return (engineState.sessions || []).filter((s) => ids.has(s.id)).map((s) => ({ id: s.id, name: s.name, status: s.status, phone: s.phone }));
}

function workspaceStats(ws) {
  return withWorkspace(ws.id, () => {
    const m = get(
      `SELECT SUM(created_at >= ${today} AND direction = 'in') AS inToday, SUM(created_at >= ${today} AND direction = 'out') AS outToday,
              SUM(created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')) AS week, MAX(created_at) AS lastMessageAt
         FROM messages`,
    );
    const c = get("SELECT COUNT(*) AS total, SUM(status = 'open') AS open, SUM(unread > 0) AS unread FROM conversations");
    const ai = getSettings('ai') || {};
    return {
      contacts: get('SELECT COUNT(*) AS n FROM contacts').n,
      conversations: { total: c.total || 0, open: c.open || 0, unread: c.unread || 0 },
      messages: { inToday: m.inToday || 0, outToday: m.outToday || 0, week: m.week || 0 },
      lastMessageAt: m.lastMessageAt || null,
      aiDraftsPending: get("SELECT COUNT(*) AS n FROM ai_drafts WHERE status = 'pending'").n,
      campaignsRunning: get("SELECT COUNT(*) AS n FROM campaigns WHERE status = 'running'").n,
      ai: {
        enabled: Boolean(ai.enabled),
        provider: ai.provider || 'auto',
        model: ai.model || '',
        mode: ai.mode || 'approve',
      },
    };
  });
}

function workspaceRow(ws) {
  const people = workspaceAccounts(ws.id);
  const owner = people.find((p) => p.role === 'owner');
  const numbers = sessionsOf(ws.id);
  return {
    id: ws.id,
    name: ws.name,
    status: ws.status,
    statusReason: ws.status_reason,
    createdAt: ws.created_at,
    approvedAt: ws.approved_at,
    owner: owner ? { id: owner.id, name: owner.name, email: owner.email, lastLogin: owner.last_login } : null,
    members: people.length,
    numbers: { total: numbers.length, ready: numbers.filter((n) => n.status === 'ready').length },
    isYours: Boolean(people.find((p) => p.is_super_admin)),
    ...workspaceStats(ws),
  };
}

r.get('/overview', (req, res) => {
  const workspaces = listWorkspaces();
  const rows = workspaces.map(workspaceRow);
  const owners = new Map(allSessionOwners().map((o) => [o.session_id, o.workspace_id]));
  const sessions = engineState.sessions || [];
  res.json({
    engine: {
      online: engineState.online,
      error: engineState.error,
      url: config.engineUrl,
      checkedAt: engineState.checkedAt,
      numbers: sessions.length,
      ready: sessions.filter((s) => s.status === 'ready').length,
      unassigned: sessions.filter((s) => !owners.get(s.id)).length,
    },
    workspaces: {
      total: workspaces.length,
      active: workspaces.filter((w) => w.status === 'active').length,
      pending: workspaces.filter((w) => w.status === 'pending').length,
      suspended: workspaces.filter((w) => w.status === 'suspended').length,
    },
    accounts: pget('SELECT COUNT(*) AS n FROM accounts').n,
    messagesToday: rows.reduce((n, w) => n + w.messages.inToday + w.messages.outToday, 0),
    signupMode: platformSetting('signupMode'),
    list: rows,
  });
});

r.get('/workspaces/:id', (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw bad('Workspace not found.', 404);
  const detail = withWorkspace(ws.id, () => {
    const rows = all(
      `SELECT substr(created_at, 1, 10) AS day, direction, COUNT(*) AS n FROM messages
        WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z','now','-13 days') GROUP BY day, direction`,
    );
    const series = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      series.push({
        day: d,
        in: rows.find((x) => x.day === d && x.direction === 'in')?.n || 0,
        out: rows.find((x) => x.day === d && x.direction === 'out')?.n || 0,
      });
    }
    return {
      series,
      activity: all('SELECT id, type, level, message, created_at FROM activity ORDER BY id DESC LIMIT 40').map((a) => ({ ...a })),
      campaigns: all('SELECT id, name, status, sent, failed, total, created_at FROM campaigns ORDER BY id DESC LIMIT 10'),
    };
  });
  res.json({
    workspace: workspaceRow(ws),
    people: workspaceAccounts(ws.id).map((a) => ({ id: a.id, name: a.name, email: a.email, role: a.role, chatScope: a.chat_scope, active: a.active, lastLogin: a.last_login, isSuperAdmin: Boolean(a.is_super_admin) })),
    numbers: sessionsOf(ws.id),
    ...detail,
  });
});

// Approve, suspend, re-activate or rename a workspace.
r.patch('/workspaces/:id', (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw bad('Workspace not found.', 404);
  const { status, name, reason } = req.body || {};
  if (status !== undefined) {
    if (!['active', 'suspended'].includes(status)) throw bad('Status must be "active" or "suspended".');
    if (status === 'suspended' && ws.id === req.user.workspaceId) throw bad('You cannot suspend your own workspace.');
    setWorkspaceStatus(ws.id, status, status === 'suspended' ? String(reason || '').slice(0, 300) || null : null);
    chatSharingChanged(ws.id);
    const verb = status === 'active' ? (ws.status === 'pending' ? 'approved' : 're-activated') : 'suspended';
    audit(`workspace.${verb}`, `${ws.name} ${verb}${reason ? `: ${reason}` : ''}`, { accountId: req.user.id, workspaceId: ws.id });
  }
  if (name?.trim()) {
    prun('UPDATE workspaces SET name = ? WHERE id = ?', name.trim().slice(0, 80), ws.id);
    audit('workspace.renamed', `${ws.name} renamed to ${name.trim()}`, { accountId: req.user.id, workspaceId: ws.id });
  }
  res.json({ workspace: workspaceRow(getWorkspace(ws.id)) });
});

// Create a workspace and its owner directly (useful when sign-ups are closed).
r.post('/workspaces', (req, res) => {
  const { businessName, name, email, password } = req.body || {};
  if (!businessName?.trim()) throw bad('Enter the business name.');
  if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '')) throw bad('Enter the owner\'s name and a valid email.');
  if (!password || password.length < 8) throw bad('Password must be at least 8 characters.');
  if (findAccountByEmail(email)) throw bad('This email already has an account.', 409);
  const ws = createWorkspace(businessName.trim().slice(0, 80), 'active');
  createAccount({ workspaceId: ws.id, name, email, password, role: 'owner', chatScope: 'all' });
  audit('workspace.created', `${ws.name} created by the super admin for ${email}`, { accountId: req.user.id, workspaceId: ws.id });
  res.json({ workspace: workspaceRow(ws) });
});

// Look at a workspace's own dashboard (read-only). Every visit is in the audit log.
r.post('/workspaces/:id/view', (req, res) => {
  const ws = getWorkspace(req.params.id);
  if (!ws) throw bad('Workspace not found.', 404);
  const me = getAccount(req.user.id);
  if (ws.id === me.workspace_id) {
    issueSession(res, me);
    return res.json({ ok: true, viewing: null });
  }
  issueSession(res, me, { view: ws.id });
  audit('workspace.viewed', `Super admin opened ${ws.name}'s dashboard (read-only)`, { accountId: me.id, workspaceId: ws.id });
  res.json({ ok: true, viewing: { id: ws.id, name: ws.name } });
});

// Give someone who is locked out (usually a business owner) a temporary password. Audited.
r.post('/accounts/:id/password', (req, res) => {
  const acc = getAccount(req.params.id);
  if (!acc) throw bad('Account not found.', 404);
  if (acc.is_super_admin) throw bad('Change your own password in Settings → Account (or SUPER_ADMIN_PASSWORD on the server).');
  const password = String(req.body?.password || '');
  if (password.length < 8) throw bad('Password must be at least 8 characters.');
  updateAccount(acc.id, { password });
  chatSharingChanged(acc.workspace_id);
  audit('account.password_reset', `Super admin set a new password for ${acc.email}`, { accountId: req.user.id, workspaceId: acc.workspace_id });
  res.json({ ok: true });
});

r.post('/view/exit', (req, res) => {
  issueSession(res, getAccount(req.user.id));
  res.json({ ok: true });
});

// Every WhatsApp number on the engine and which workspace owns it.
r.get('/numbers', (req, res) => {
  const owners = new Map(allSessionOwners().map((o) => [o.session_id, o.workspace_id]));
  const names = new Map(listWorkspaces().map((w) => [w.id, w.name]));
  res.json({
    numbers: (engineState.sessions || []).map((s) => ({
      id: s.id,
      name: s.name,
      status: s.status,
      phone: s.phone,
      workspaceId: owners.get(s.id) ?? null,
      workspaceName: names.get(owners.get(s.id)) ?? null,
    })),
    workspaces: listWorkspaces().map((w) => ({ id: w.id, name: w.name, status: w.status })),
  });
});

r.patch('/numbers/:sessionId', (req, res) => {
  const sid = req.params.sessionId;
  const target = req.body?.workspaceId ? getWorkspace(req.body.workspaceId) : null;
  if (req.body?.workspaceId && !target) throw bad('Workspace not found.', 404);
  assignSession(sid, target?.id ?? null);
  audit('number.assigned', `Number ${sid} ${target ? `assigned to ${target.name}` : 'unassigned'}`, { accountId: req.user.id, workspaceId: target?.id ?? null });
  res.json({ ok: true });
});

r.get('/settings', (req, res) => {
  res.json({ signupMode: platformSetting('signupMode'), publicUrl: config.publicUrl, engineCallbackUrl: config.engineCallbackUrl });
});

r.put('/settings', (req, res) => {
  const { signupMode } = req.body || {};
  if (signupMode !== undefined) {
    if (!['open', 'closed'].includes(signupMode)) throw bad('Sign-up mode must be open or closed.');
    setPlatformSetting('signupMode', signupMode);
    audit('platform.settings', `Sign-ups set to "${signupMode}"`, { accountId: req.user.id });
  }
  res.json({ signupMode: platformSetting('signupMode') });
});

r.get('/audit', (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 150));
  const rows = pall(
    `SELECT a.*, w.name AS workspace_name, ac.name AS account_name FROM platform_audit a
       LEFT JOIN workspaces w ON w.id = a.workspace_id LEFT JOIN accounts ac ON ac.id = a.account_id
      ORDER BY a.id DESC LIMIT ?`,
    limit,
  );
  res.json({ audit: rows.map((a) => ({ ...a, meta: parseJson(a.meta, null) })) });
});

export default r;
