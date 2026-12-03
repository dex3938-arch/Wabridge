// WaBridge feature test — no phone, no WhatsApp engine and no Anthropic key needed.
//   npm run test:features            run every check and exit
//   npm run test:features -- --keep  keep the demo running at http://127.0.0.1:8091 to look at the UI
// Starts the real WaBridge server on a throwaway database, with a fake WhatsApp engine and a fake
// Claude API, then drives it with signed webhook events: AI auto/approve modes and drafts, hand-off,
// lead capture, STOP/START guarded on every send, backlog handling, and the multi-workspace rules
// (sign-up approval, isolation between businesses, super admin view, chat sharing inside a team).
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(os.tmpdir(), 'wabridge-feature-test');
const KEEP = process.argv.includes('--keep');
const PORT = 8091;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { email: 'admin@example.test', password: 'demo-pass-12345' };
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });

let passed = 0;
let failed = 0;
const ok = (name, cond, extra = '') => {
  if (cond) passed++, console.log(`  ✔ ${name}`);
  else failed++, console.log(`  ✘ ${name} ${extra}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b ? JSON.parse(b) : {})); });

// ---- fake WhatsApp engine ----
const sent = [];
const sessions = [];
const engine = createServer(async (req, res) => {
  const body = req.method === 'GET' ? {} : await readBody(req);
  const url = req.url.split('?')[0];
  if (url === '/api/health') return json(res, 200, { status: 'ok' });
  if (url === '/api/sessions' && req.method === 'POST') {
    const s = { id: `sess-${body.name}`, name: body.name, status: 'ready', phone: `91900000${String(sessions.length).padStart(4, '0')}` };
    sessions.push(s);
    return json(res, 201, s);
  }
  if (url === '/api/sessions') return json(res, 200, sessions);
  const start = url.match(/^\/api\/sessions\/([^/]+)\/start$/);
  if (start) return json(res, 200, sessions.find((s) => s.id === decodeURIComponent(start[1])) || {});
  if (url.endsWith('/webhooks') && req.method === 'GET') return json(res, 200, []);
  if (url.endsWith('/webhooks')) return json(res, 201, { id: 'wh-e2e' });
  if (url.endsWith('/messages/send-text')) {
    sent.push({ ...body, session: decodeURIComponent(url.split('/')[3]) });
    return json(res, 201, { messageId: `true_${body.chatId}_OUT${sent.length}`, timestamp: Math.floor(Date.now() / 1000) });
  }
  json(res, 200, {});
});

// ---- fake Claude (Messages API) ----
const claudeCalls = [];
const claude = createServer(async (req, res) => {
  const body = await readBody(req);
  claudeCalls.push(body);
  const schema = body.output_config?.format?.schema;
  const last = body.messages.at(-1).content;
  let text;
  if (schema?.properties?.lead_score) text = JSON.stringify({ name: 'Riya', phone: null, requirement: 'business website', budget: '20k', lead_score: 'hot' });
  else if (/refund/i.test(last)) text = JSON.stringify({ reply: 'A team member will get back to you shortly.', needs_human: true, confidence: 'low' });
  else if (/maybe/i.test(last)) text = JSON.stringify({ reply: 'I think we open at 10 on Sundays.', needs_human: false, confidence: 'low' });
  else if (/garbage/i.test(last)) text = 'Sure! here is my answer without any JSON';
  else text = JSON.stringify({ reply: 'Website design starts at ₹15,000.', needs_human: false, confidence: 'high' });
  json(res, 200, { id: 'msg_e2e', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });
});

await new Promise((r) => engine.listen(0, '127.0.0.1', r));
await new Promise((r) => claude.listen(0, '127.0.0.1', r));
const env = {
  ...process.env,
  DATA_DIR: DATA,
  PORT: String(PORT),
  HOST: '127.0.0.1',
  ENGINE_URL: `http://127.0.0.1:${engine.address().port}`,
  ENGINE_API_KEY: 'e2e',
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${claude.address().port}`,
  WABRIDGE_PUBLIC_URL: BASE,
  SUPER_ADMIN_EMAIL: ADMIN.email,
  SUPER_ADMIN_PASSWORD: ADMIN.password,
  SUPER_ADMIN_NAME: 'Demo Admin',
};
for (const k of ['ANTHROPIC_API_KEY', 'OPENWA_URL', 'OPENWA_API_KEY', 'RENDER_EXTERNAL_URL', 'ENGINE_CALLBACK_URL']) delete env[k];
const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

// One cookie jar per signed-in person.
function client() {
  const jar = { cookie: '' };
  jar.call = async (method, url, body, headers = {}) => {
    const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', Cookie: jar.cookie, ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) jar.cookie = set.split(';')[0];
    const t = await res.text();
    let data = t;
    try { data = JSON.parse(t); } catch {}
    return { status: res.status, data };
  };
  return jar;
}
const admin = client();
const call = admin.call;
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(150); }
  return null;
}

try {
  ok('server starts', await until(async () => (await fetch(`${BASE}/healthz`).catch(() => null))?.ok, 15000));
  ok('super admin from SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD can sign in', (await call('POST', '/api/auth/login', ADMIN)).data?.user?.isSuperAdmin === true);
  await call('PUT', '/api/settings/safety', { replyDelayMin: 0, replyDelayMax: 0 });
  ok('AI enabled (auto mode)', (await call('PUT', '/api/settings/ai', { enabled: true, apiKey: 'sk-ant-e2e', mode: 'auto', leadCapture: true, knowledge: 'Website design from Rs 15,000.' })).status === 200);
  ok('rejects an unknown AI mode', (await call('PUT', '/api/settings/ai', { mode: 'yolo' })).status === 400);
  const created = await call('POST', '/api/numbers', { name: 'main', label: 'Main number' });
  const SESSION = created.data?.session?.id;
  ok('a number added in WaBridge belongs to this workspace', SESSION === 'sess-w1-main', JSON.stringify(created.data));
  ok('engine number is ready', await until(async () => (await call('GET', '/api/numbers')).data?.numbers?.some((x) => x.status === 'ready'), 15000));

  const pdb = new DatabaseSync(path.join(DATA, 'platform.sqlite'), { readOnly: true });
  const db = new DatabaseSync(path.join(DATA, 'workspaces', 'ws-1.sqlite'), { readOnly: true });
  const secret = () => JSON.parse(pdb.prepare("SELECT value FROM platform_settings WHERE key = 'engineWebhookSecret'").get()?.value || 'null');
  ok('engine webhook secret exists', Boolean(await until(() => secret())));

  let n = 0;
  async function inbound(phone, body, { ageSec = 0, name = 'Riya Test', session = SESSION } = {}) {
    const id = `E2E_${++n}_${crypto.randomBytes(3).toString('hex')}`;
    const event = { event: 'message.received', timestamp: new Date().toISOString(), sessionId: session, idempotencyKey: `k_${id}`, deliveryId: `d_${id}`,
      data: { id, from: `${phone}@c.us`, to: 'me@c.us', chatId: `${phone}@c.us`, body, type: 'text', timestamp: Math.floor(Date.now() / 1000) - ageSec, fromMe: false, isGroup: false, kind: 'individual', contact: { pushName: name } } };
    const raw = JSON.stringify(event);
    const sig = `sha256=${crypto.createHmac('sha256', secret()).update(raw).digest('hex')}`;
    const r = await call('POST', '/hooks/engine', raw, { 'X-OpenWA-Signature': sig });
    if (r.status !== 200) throw new Error(`hook ${r.status}`);
  }
  const convOf = async (phone, who = admin) => (await who.call('GET', `/api/conversations?status=all&q=${phone}`)).data.conversations?.[0];
  const outs = async (convId) => (await call('GET', `/api/conversations/${convId}/messages`)).data.messages.filter((m) => m.direction === 'out');
  const contactOf = (phone) => db.prepare('SELECT * FROM contacts WHERE phone = ?').get(phone);
  const draftsOf = (convId) => db.prepare('SELECT * FROM ai_drafts WHERE conversation_id = ? ORDER BY id').all(convId);
  const sentTo = (phone) => sent.filter((s) => s.chatId === `${phone}@c.us`).map((s) => s.text);

  console.log('\n— AI auto mode, confident answer —');
  const p1 = '919811100001';
  await inbound(p1, 'Website banane ka price kya hai?');
  const c1 = await until(() => convOf(p1));
  const o1 = await until(async () => (await outs(c1.id)).find((m) => m.author === 'ai'));
  ok('confident AI reply was sent', o1?.body === 'Website design starts at ₹15,000.' && sentTo(p1).length === 1, JSON.stringify(o1));
  ok('AI asked for structured JSON output', claudeCalls.some((c) => c.output_config?.format?.type === 'json_schema' && c.output_config.format.schema.required.includes('needs_human')));
  ok('the answer is logged as a sent draft', (await until(() => draftsOf(c1.id).find((d) => d.status === 'sent'))) !== null);
  const lead = await until(() => { const c = contactOf(p1); return c && JSON.parse(c.fields).lead_score === 'hot' ? c : null; });
  ok('lead captured on the contact (requirement, budget, hot tag)', lead && JSON.parse(lead.fields).budget === '20k' && JSON.parse(lead.tags).includes('lead-hot'), JSON.stringify(lead));

  console.log('\n— AI unsure → draft waits for approval —');
  const p2 = '919811100002';
  await inbound(p2, 'Are you open on Sunday maybe?');
  const c2 = await until(() => convOf(p2));
  const d2 = await until(async () => (await call('GET', `/api/conversations/${c2.id}`)).data.draft);
  ok('low-confidence answer waits as a draft, nothing sent', d2?.confidence === 'low' && sentTo(p2).length === 0, JSON.stringify(d2));
  const q = await call('GET', '/api/conversations?status=all&drafts=1');
  ok('"AI drafts" view lists the chat and counts it', q.data.conversations.some((c) => c.id === c2.id && c.pending_drafts === 1) && q.data.counts.drafts >= 1, JSON.stringify(q.data.counts));
  const ap = await call('POST', `/api/conversations/${c2.id}/drafts/${d2.id}/send`, { text: 'Yes, we are open 11am–5pm on Sundays.' });
  ok('approving with an edit sends the edited text', ap.status === 200 && sentTo(p2)[0] === 'Yes, we are open 11am–5pm on Sundays.', JSON.stringify(ap.data).slice(0, 200));
  ok('approving twice is refused (no double send)', (await call('POST', `/api/conversations/${c2.id}/drafts/${d2.id}/send`)).status === 409 && sentTo(p2).length === 1);
  ok('approved draft is marked sent', draftsOf(c2.id).at(-1).status === 'sent');

  console.log('\n— AI wants a person / unusable AI answer —');
  const p3 = '919811100003';
  await inbound(p3, 'I want a refund for my order');
  const c3 = await until(async () => { const c = await convOf(p3); return c?.bot_paused ? c : null; });
  ok('needs_human pauses the bot and moves the chat to Pending', c3?.bot_paused === 1 && c3?.status === 'pending', JSON.stringify(c3));
  ok('…and its polite holding line still goes out (auto mode)', Boolean(await until(() => sentTo(p3).length === 1)));
  const p4 = '919811100004';
  await inbound(p4, 'garbage please');
  const c4 = await until(async () => { const c = await convOf(p4); return c?.bot_paused ? c : null; });
  ok('malformed AI output → hand-off, nothing sent', c4?.bot_paused === 1 && sentTo(p4).length === 0);

  console.log('\n— approve mode —');
  await call('PUT', '/api/settings/ai', { mode: 'approve' });
  const p5 = '919811100005';
  await inbound(p5, 'Website price?');
  const c5 = await until(() => convOf(p5));
  const d5 = await until(async () => (await call('GET', `/api/conversations/${c5.id}`)).data.draft);
  ok('even a confident answer waits for approval', d5?.confidence === 'high' && sentTo(p5).length === 0);
  ok('discard works', (await call('POST', `/api/conversations/${c5.id}/drafts/${d5.id}/discard`)).status === 200 && draftsOf(c5.id).at(-1).status === 'discarded');
  await inbound(p5, 'And SEO price?');
  const d5b = await until(async () => (await call('GET', `/api/conversations/${c5.id}`)).data.draft);
  await call('POST', `/api/conversations/${c5.id}/messages`, { text: 'Let me check and call you.' });
  ok('a manual agent reply retires the pending draft', draftsOf(c5.id).find((d) => d.id === d5b.id).status === 'superseded');
  await call('PUT', '/api/settings/ai', { mode: 'auto' });

  console.log('\n— STOP / START, guarded on every send —');
  const p6 = '919811100006';
  await inbound(p6, 'Are you open on Sunday maybe?');
  const c6 = await until(() => convOf(p6));
  await until(async () => (await call('GET', `/api/conversations/${c6.id}`)).data.draft);
  await inbound(p6, 'Stop!');
  const optedOut = await until(() => contactOf(p6)?.opted_out === 1);
  ok('"Stop!" (with punctuation) opts the contact out', Boolean(optedOut));
  ok('one confirmation reply goes out', Boolean(await until(() => sentTo(p6).length === 1)) && /unsubscribed/i.test(sentTo(p6)[0]));
  ok('the pending AI draft is dropped', draftsOf(c6.id).every((d) => d.status !== 'pending'));
  await inbound(p6, 'STOP');
  await inbound(p6, 'price?');
  await sleep(1500);
  ok('repeat STOP and later messages get nothing', sentTo(p6).length === 1, JSON.stringify(sentTo(p6)));
  const agent = await call('POST', `/api/conversations/${c6.id}/messages`, { text: 'hello?' });
  ok('agent send is refused with 409', agent.status === 409 && /opted out/i.test(agent.data.error), JSON.stringify(agent.data));
  const key = (await call('POST', '/api/integrations/api-keys', { name: 'E2E' })).data.key;
  const api = await call('POST', '/api/v1/messages', { to: p6, text: 'promo' }, { 'X-WaBridge-Key': key, Cookie: '' });
  ok('public API send is refused with 409 and code OPTED_OUT', api.status === 409 && api.data.code === 'OPTED_OUT', JSON.stringify(api.data));
  ok('blocked sends are in the activity log', db.prepare("SELECT COUNT(*) AS n FROM activity WHERE type = 'message.blocked'").get().n >= 2);
  ok('nothing reached WhatsApp after the confirmation', sentTo(p6).length === 1);
  await inbound(p6, 'START', { ageSec: 120 });
  await sleep(1200);
  ok('a START sent BEFORE the STOP (delivered late) is ignored', contactOf(p6).opted_out === 1);
  await inbound(p6, 'START');
  ok('a newer START resubscribes', Boolean(await until(() => contactOf(p6).opted_out === 0)));
  ok('…with the opt-in confirmation', Boolean(await until(() => sentTo(p6).length === 2)));

  const p7 = '919811100007';
  await inbound(p7, 'Can I stop by tomorrow?');
  await until(() => sentTo(p7).length === 1);
  ok('"Can I stop by tomorrow?" is NOT an opt-out', contactOf(p7)?.opted_out === 0 && sentTo(p7).length === 1);

  console.log('\n— hand-off words and rules —');
  await call('POST', '/api/automations', { name: 'Price rule', trigger: 'keyword', matchType: 'contains', keywords: 'price', replyBody: 'Our price list: example.com/prices', priority: 1 });
  const p8 = '919811100008';
  await inbound(p8, 'I want to talk to an agent about the price');
  const c8 = await until(async () => { const c = await convOf(p8); return c?.bot_paused ? c : null; });
  ok('hand-off word wins over a matching rule', c8?.bot_paused === 1 && !sentTo(p8).some((t) => t.includes('price list')), JSON.stringify(sentTo(p8)));
  const p9 = '919811100009';
  await inbound(p9, 'agents of change, what is the price?');
  await until(() => sentTo(p9).length === 1);
  ok('"agents" is not the hand-off word "agent"', sentTo(p9)[0]?.includes('price list') && !(await convOf(p9)).bot_paused, JSON.stringify(sentTo(p9)));

  console.log('\n— backlog after a reconnect —');
  const p10 = '919811100010';
  await inbound(p10, 'price?', { ageSec: 3600 });
  await sleep(1500);
  ok('an hour-old message is stored but not answered', Boolean(await convOf(p10)) && sentTo(p10).length === 0);

  console.log('\n— sign-up and isolation between businesses —');
  const tenant = client();
  const signup = await tenant.call('POST', '/api/auth/signup', { name: 'Tina Shop', email: 'tina@example.test', password: 'tina-pass-123', businessName: 'Tina Fashion' });
  ok('a new business can sign up and starts immediately (active, no approval required)', signup.status === 200 && signup.data.user?.workspaceStatus === 'active', JSON.stringify(signup.data));
  ok('…and can use the workspace at once', (await tenant.call('GET', '/api/overview')).status === 200);
  const wsList = (await call('GET', '/api/platform/overview')).data;
  const tinaWs = wsList.list.find((w) => w.name === 'Tina Fashion');
  ok('the super admin sees the new active workspace & its LLM config in the portal', tinaWs?.status === 'active' && Boolean(tinaWs?.ai), JSON.stringify(tinaWs));
  ok('a business cannot open the super admin portal', (await tenant.call('GET', '/api/platform/overview')).status === 403);
  const tinaNum = await tenant.call('POST', '/api/numbers', { name: 'main', label: 'Tina number' });
  const TINA = tinaNum.data?.session?.id;
  ok('the same number name in two workspaces does not collide', TINA === `sess-w${tinaWs.id}-main`, JSON.stringify(tinaNum.data));
  ok("each workspace lists only its own numbers", (await tenant.call('GET', '/api/numbers')).data.numbers.map((x) => x.id).join() === TINA && !(await call('GET', '/api/numbers')).data.numbers.some((x) => x.id === TINA));
  await inbound('919822200001', 'Hi Tina, kurta price?', { session: TINA, name: 'Kavya' });
  ok("a message to the business's number lands in its own inbox", Boolean(await until(() => convOf('919822200001', tenant))));
  ok('…and never in another workspace', !(await convOf('919822200001')));
  const tinaOverview = (await tenant.call('GET', '/api/overview')).data;
  ok("its overview counts only its own data", tinaOverview.contacts.total === 1 && tinaOverview.numbers.total === 1, JSON.stringify(tinaOverview.contacts));
  ok('it cannot send from another workspace\'s number (inbox)', (await tenant.call('POST', '/api/conversations/start', { sessionId: SESSION, phone: '919811100099', text: 'hi' })).data?.code === 'NOT_YOUR_NUMBER');
  ok('…or start a campaign on it', (await tenant.call('POST', '/api/campaigns', { name: 'x', sessionId: SESSION, body: 'hi' })).status === 403);
  const tinaKey = (await tenant.call('POST', '/api/integrations/api-keys', { name: 'Tina API' })).data.key;
  const pub = (url, body) => fetch(BASE + url, { method: body ? 'POST' : 'GET', headers: { 'X-WaBridge-Key': tinaKey, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null) }));
  ok("its API key lists only its own numbers", (await pub('/api/v1/numbers')).data.numbers.map((x) => x.id).join() === TINA);
  ok("…and cannot send from someone else's number", (await pub('/api/v1/messages', { to: '919811100099', text: 'hi', numberId: SESSION })).status === 404);
  ok('engine access through the API is limited to its own numbers', (await pub('/api/v1/engine/sessions')).status === 403 && (await pub(`/api/v1/engine/sessions/${SESSION}/chats`)).status === 403);
  ok("…and cannot touch WaBridge's webhook on its own number", (await pub(`/api/v1/engine/sessions/${TINA}/webhooks`)).status === 403);
  ok('the full engine explorer is super admin only', (await tenant.call('POST', '/api/explorer', { method: 'GET', path: '/api/sessions' })).status === 403);

  console.log('\n— super admin views a workspace (read-only) —');
  ok('super admin opens the business dashboard', (await call('POST', `/api/platform/workspaces/${tinaWs.id}/view`)).data?.viewing?.id === tinaWs.id);
  const viewConv = await convOf('919822200001');
  ok("…sees that business's chats", Boolean(viewConv));
  ok(
    '…with chat previews and messages redacted for customer privacy',
    viewConv?.privacyMode !== false &&
      !String(viewConv.last_message || '').includes('kurta') &&
      (await call('GET', `/api/conversations/${viewConv.id}/messages`)).data.messages.every(
        (m) => m.redacted && !String(m.body || '').includes('kurta'),
      ),
  );
  ok('…but cannot send or change anything', (await call('POST', `/api/conversations/${viewConv.id}/messages`, { text: 'hello' })).data?.code === 'READ_ONLY_VIEW');
  ok('every view is written to the audit log', (await call('GET', '/api/platform/audit')).data.audit.some((a) => a.type === 'workspace.viewed'));
  await call('POST', '/api/platform/view/exit');
  ok('leaving the view returns to the own workspace', !(await convOf('919822200001')) && Boolean(await convOf('919811100001')));
  await call('PATCH', `/api/platform/workspaces/${tinaWs.id}`, { status: 'suspended', reason: 'Unpaid invoice' });
  ok('a suspended business is locked out', (await tenant.call('GET', '/api/overview')).data?.code === 'WORKSPACE_SUSPENDED');
  ok("…including its API key", (await pub('/api/v1/numbers')).status === 403);
  await call('PATCH', `/api/platform/workspaces/${tinaWs.id}`, { status: 'active' });
  ok('…and works again once re-activated', (await tenant.call('GET', '/api/overview')).status === 200);

  console.log('\n— super admin helps a locked-out business owner —');
  const tinaOwner = (await call('GET', `/api/platform/workspaces/${tinaWs.id}`)).data.people.find((p) => p.role === 'owner');
  ok('super admin sets a temporary password for the owner', (await call('POST', `/api/platform/accounts/${tinaOwner.id}/password`, { password: 'tina-temp-pass-1' })).status === 200);
  ok("the owner's pre-reset cookie is invalidated after password change (401)", (await tenant.call('GET', '/api/overview')).status === 401);
  const tina2 = client();
  ok('…the owner signs in with it', (await tina2.call('POST', '/api/auth/login', { email: 'tina@example.test', password: 'tina-temp-pass-1' })).status === 200);
  ok('…the old password stops working', (await client().call('POST', '/api/auth/login', { email: 'tina@example.test', password: 'tina-pass-123' })).status === 401);
  ok('…and the reset is in the audit log', (await call('GET', '/api/platform/audit')).data.audit.some((a) => a.type === 'account.password_reset'));
  ok("a business owner cannot reset other people's passwords this way", (await tina2.call('POST', `/api/platform/accounts/${tinaOwner.id}/password`, { password: 'not-allowed-1' })).status === 403);
  const superId = (await call('GET', '/api/auth/me')).data.user.id;
  ok("the super admin's own password is not reset from the portal", (await call('POST', `/api/platform/accounts/${superId}/password`, { password: 'whatever-123' })).status === 400);

  console.log('\n— team members see only the chats the owner shares —');
  ok('owner adds an agent', (await call('POST', '/api/team', { name: 'Arun Agent', email: 'arun@example.test', password: 'arun-pass-123', role: 'agent' })).status === 200);
  ok('owner adds an admin', (await call('POST', '/api/team', { name: 'Asha Admin', email: 'asha@example.test', password: 'asha-pass-123', role: 'admin' })).status === 200);
  const team = (await call('GET', '/api/team')).data.users;
  const arun = team.find((u) => u.email === 'arun@example.test');
  const asha = team.find((u) => u.email === 'asha@example.test');
  ok('new members start with "only shared chats"', arun.chatScope === 'selected' && asha.chatScope === 'selected');
  const arunClient = client();
  await arunClient.call('POST', '/api/auth/login', { email: 'arun@example.test', password: 'arun-pass-123' });
  ok('a new agent sees an empty inbox', (await arunClient.call('GET', '/api/conversations?status=all')).data.conversations.length === 0);
  const ownerChats = (await call('GET', '/api/conversations?status=all')).data.conversations;
  ok('…while the owner sees every chat', ownerChats.length >= 10, String(ownerChats.length));
  const [chatA, chatB, chatC] = ownerChats;
  ok("the agent cannot open a chat that wasn't shared", (await arunClient.call('GET', `/api/conversations/${chatA.id}`)).status === 404 && (await arunClient.call('GET', `/api/conversations/${chatA.id}/messages`)).status === 404);
  ok("…or send into it", (await arunClient.call('POST', `/api/conversations/${chatA.id}/messages`, { text: 'hi' })).status === 404);
  ok('owner shares exactly 2 chats with the agent', (await call('PUT', `/api/team/${arun.id}/chats`, { conversationIds: [chatA.id, chatB.id] })).data?.shared === 2);
  const agentList = (await arunClient.call('GET', '/api/conversations?status=all')).data;
  ok('the agent now sees those 2 chats and nothing else', agentList.conversations.map((c) => c.id).sort().join() === [chatA.id, chatB.id].sort().join() && agentList.restricted === true, JSON.stringify(agentList.conversations.map((c) => c.id)));
  ok('…and can open and reply in them', (await arunClient.call('GET', `/api/conversations/${chatA.id}/messages`)).status === 200);
  ok('…but still not the others', (await arunClient.call('GET', `/api/conversations/${chatC.id}`)).status === 404);
  ok('an agent cannot see contacts, campaigns, settings or the activity log', (await Promise.all(['/api/contacts', '/api/campaigns', '/api/settings', '/api/activity'].map((u) => arunClient.call('GET', u)))).every((r) => r.status === 403));
  ok('an agent cannot start new chats', (await arunClient.call('POST', '/api/conversations/start', { sessionId: SESSION, phone: '919811100088', text: 'hi' })).status === 403);
  ok('an agent cannot assign chats or change sharing', (await arunClient.call('PATCH', `/api/conversations/${chatA.id}`, { assignedTo: arun.id })).status === 403 && (await arunClient.call('PUT', `/api/team/${arun.id}/chats`, { conversationIds: [chatC.id] })).status === 403);
  ok("an agent's overview only counts shared chats", (await arunClient.call('GET', '/api/overview')).data.minimal === true);
  ok('assigning a chat to the agent hands it over', (await call('PATCH', `/api/conversations/${chatC.id}`, { assignedTo: arun.id })).status === 200 && (await arunClient.call('GET', `/api/conversations/${chatC.id}`)).status === 200);
  const adminUser = client();
  await adminUser.call('POST', '/api/auth/login', { email: 'asha@example.test', password: 'asha-pass-123' });
  ok('an admin manages contacts but sees only shared chats too', (await adminUser.call('GET', '/api/contacts')).status === 200 && (await adminUser.call('GET', '/api/conversations?status=all')).data.conversations.length === 0);
  ok('only the owner can give someone "all chats"', (await adminUser.call('PUT', `/api/team/${asha.id}`, { chatScope: 'all' })).status === 403);
  ok('an admin with shared chats only cannot create API keys or webhooks (they would read every chat)',
    (await adminUser.call('POST', '/api/integrations/api-keys', { name: 'sneaky' })).data?.code === 'ALL_CHATS_ONLY' &&
      (await adminUser.call('POST', '/api/integrations/webhooks', { url: 'https://example.test/hook' })).data?.code === 'ALL_CHATS_ONLY');
  const agentNumberCalls = await Promise.all([
    arunClient.call('GET', `/api/numbers/${SESSION}/qr`),
    arunClient.call('POST', `/api/numbers/${SESSION}/sync-chats`, {}),
    arunClient.call('GET', `/api/numbers/${SESSION}/groups`),
    arunClient.call('POST', `/api/numbers/${SESSION}/check`, { phones: ['919811100001'] }),
  ]);
  ok('an agent cannot fetch a QR code, sync chats, list groups or check numbers', agentNumberCalls.every((r) => r.status === 403), agentNumberCalls.map((r) => r.status).join());
  await call('PUT', `/api/team/${asha.id}`, { chatScope: 'all' });
  ok('…and once the owner does, the admin sees every chat', (await adminUser.call('GET', '/api/conversations?status=all')).data.conversations.length === ownerChats.length);
  ok('…and may then manage API keys', (await adminUser.call('GET', '/api/integrations/api-keys')).status === 200);

  // Live updates: the agent's open dashboard must not receive events about chats it can't see.
  const events = [];
  const ctrl = new AbortController();
  const stream = await fetch(`${BASE}/api/events`, { headers: { Cookie: arunClient.cookie }, signal: ctrl.signal });
  const reader = stream.body.getReader();
  void (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; events.push(new TextDecoder().decode(value)); } } catch {} })();
  await sleep(300);
  await inbound(chatC.phone || '919811100003', 'message in a shared chat');
  await inbound('919811100006', 'message in a chat the agent cannot see');
  await sleep(1500);
  ctrl.abort();
  const seen = events.join('');
  ok('live updates reach the agent for shared chats', seen.includes('message in a shared chat'));
  ok('…and never for chats it cannot see', !seen.includes('the agent cannot see'));

  console.log('\n— taking access away applies to open tabs at once —');
  const openStream = async (cookie) => {
    const out = { text: '', closed: false };
    const ac = new AbortController();
    const res = await fetch(`${BASE}/api/events`, { headers: { Cookie: cookie }, signal: ac.signal });
    const rd = res.body.getReader();
    void (async () => {
      try { for (;;) { const { value, done } = await rd.read(); if (done) break; out.text += new TextDecoder().decode(value); } } catch {}
      out.closed = true;
    })();
    out.stop = () => ac.abort();
    await sleep(300);
    return out;
  };
  const ashaStream = await openStream(adminUser.cookie);
  const arunStream = await openStream(arunClient.cookie);
  await call('PUT', `/api/team/${asha.id}`, { chatScope: 'selected' });
  await inbound('919811100007', 'sent after the admin lost all-chats access');
  await sleep(1200);
  ok('an admin moved back to "only shared chats" stops getting other chats live, without reloading', !ashaStream.text.includes('lost all-chats access'));
  const promo = (await call('POST', '/api/campaigns', { name: 'Private promo', sessionId: SESSION, body: 'Secret Diwali offer 40% off' })).data.campaign;
  await call('POST', `/api/campaigns/${promo.id}/pause`);
  await sleep(500);
  ok('campaign progress (with its text) reaches admins but not agents', ashaStream.text.includes('Secret Diwali offer') && !arunStream.text.includes('Secret Diwali offer'));
  await call('DELETE', `/api/campaigns/${promo.id}`);
  await call('PUT', `/api/team/${arun.id}`, { active: false });
  await inbound(chatA.phone, 'sent after the agent was switched off');
  await sleep(1200);
  ok('switching a member off closes their open live connection', arunStream.closed && !arunStream.text.includes('agent was switched off'));
  await call('PUT', `/api/team/${arun.id}`, { active: true });
  ashaStream.stop();
  arunStream.stop();

  console.log('\n— sign-in protection and sign-up control —');
  const stranger = client();
  let lastStatus = 0;
  for (let i = 0; i < 9; i++) lastStatus = (await stranger.call('POST', '/api/auth/login', { email: 'arun@example.test', password: 'wrong-pass' })).status;
  ok('repeated wrong passwords are blocked for a while (429)', lastStatus === 429);
  ok('…even with the right password during the block', (await stranger.call('POST', '/api/auth/login', { email: 'arun@example.test', password: 'arun-pass-123' })).status === 429);
  await call('PUT', '/api/platform/settings', { signupMode: 'closed' });
  ok('the super admin can close sign-ups', (await client().call('POST', '/api/auth/signup', { name: 'X', email: 'x@example.test', password: 'xxxxxxxx', businessName: 'X' })).status === 403);
  await call('PUT', '/api/platform/settings', { signupMode: 'open' });

  if (KEEP) {
    // Leave one chat with an AI draft waiting and one opted-out chat, for looking at the inbox UI.
    await inbound('919811100011', 'Do you also make apps? maybe for my shop', { name: 'Aman Gupta' });
    await inbound('919811100012', 'STOP', { name: 'Neha Kapoor' });
    await sleep(1500);
    // An agent who sees only two shared chats (ravi@example.test / ravi-pass-123).
    await call('POST', '/api/team', { name: 'Ravi Agent', email: 'ravi@example.test', password: 'ravi-pass-123', role: 'agent' });
    const ravi = (await call('GET', '/api/team')).data.users.find((u) => u.email === 'ravi@example.test');
    const two = (await call('GET', '/api/conversations?status=all')).data.conversations.slice(0, 2).map((c) => c.id);
    await call('PUT', `/api/team/${ravi.id}/chats`, { conversationIds: two });
  }
} catch (e) {
  failed++;
  console.log(`  ✘ crashed: ${e.stack}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) console.log('\n--- server log ---\n' + serverLog.slice(-3000));
if (KEEP) {
  console.log(`\nKept running: ${BASE}  (super admin ${ADMIN.email} / ${ADMIN.password}, agent ravi@example.test / ravi-pass-123)`);
} else {
  server.kill();
  engine.close();
  claude.close();
  process.exit(failed ? 1 : 0);
}
