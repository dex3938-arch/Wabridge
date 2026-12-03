import { useState } from 'react';
import {
  Building2,
  Users,
  Smartphone,
  MessagesSquare,
  ShieldCheck,
  Eye,
  CheckCircle2,
  PauseCircle,
  PlayCircle,
  Plus,
  ScrollText,
  Settings2,
  Server,
  Bot,
  KeyRound,
} from 'lucide-react';
import { api } from '../lib/api.js';
import { useLoad, useToast } from '../lib/app.jsx';
import { Badge, Button, Callout, Card, CardHeader, EmptyState, Field, Input, Modal, PageHeader, Select, Spinner, Stat, Tabs, cx, useConfirm } from '../components/ui.jsx';
import AreaChart from '../components/Chart.jsx';
import { dateTime, timeAgo } from '../lib/format.js';

const STATUS = {
  active: { tone: 'green', label: 'Active' },
  pending: { tone: 'amber', label: 'Waiting for approval' },
  suspended: { tone: 'red', label: 'Suspended' },
};

// Opens a workspace's own dashboard, read-only. The page reloads so every screen shows that workspace.
async function viewWorkspace(ws, toast) {
  try {
    await api.post(`/api/platform/workspaces/${ws.id}/view`);
    window.location.href = '/';
  } catch (e) {
    toast(e.message, 'error');
  }
}

function WorkspaceDetail({ id, onClose }) {
  const { data, loading } = useLoad(() => (id ? api.get(`/api/platform/workspaces/${id}`) : Promise.resolve(null)), [id]);
  const toast = useToast();
  const [resetFor, setResetFor] = useState(null);
  const [newPass, setNewPass] = useState('');
  const [saving, setSaving] = useState(false);
  const w = data?.workspace;
  const savePassword = async () => {
    setSaving(true);
    try {
      await api.post(`/api/platform/accounts/${resetFor.id}/password`, { password: newPass });
      toast(`New password set for ${resetFor.name}. Share it with them privately.`);
      setResetFor(null);
      setNewPass('');
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
    <Modal open={Boolean(id)} onClose={onClose} size="lg" icon={Building2} title={w?.name || 'Workspace'}
      description={w ? `${STATUS[w.status]?.label || w.status} · created ${dateTime(w.createdAt)}` : undefined}
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button>{w && !w.isYours && w.status === 'active' && <Button icon={Eye} onClick={() => viewWorkspace(w, toast)}>Open dashboard</Button>}</>}>
      {loading || !data ? (
        <div className="flex justify-center py-12"><Spinner /></div>
      ) : (
        <div className="space-y-6">
          <div className="grid gap-3 sm:grid-cols-4">
            {[
              ['Chats', w.conversations.total],
              ['Contacts', w.contacts],
              ['Messages today', w.messages.inToday + w.messages.outToday],
              ['Last 7 days', w.messages.week],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl bg-slate-50 px-3 py-2.5 dark:bg-ink-850">
                <p className="text-xs text-slate-500">{label}</p>
                <p className="text-xl font-extrabold tabular-nums">{value}</p>
              </div>
            ))}
          </div>
          <div>
            <p className="label">Messages, last 14 days</p>
            <AreaChart data={data.series} height={160} />
          </div>
          <div className="grid gap-6 sm:grid-cols-2">
            <div>
              <p className="label">People</p>
              <ul className="space-y-1.5 text-sm">
                {data.people.map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate">{p.name} <span className="text-slate-400">· {p.email}</span></span>
                    <span className="flex shrink-0 items-center gap-1">
                      <Badge tone={p.role === 'owner' ? 'brand' : 'slate'}>{p.role}</Badge>
                      {!p.isSuperAdmin && (
                        <Button size="iconSm" variant="ghost" title={`Set a new password for ${p.name}`} aria-label={`Set a new password for ${p.name}`} onClick={() => { setNewPass(''); setResetFor(p); }}>
                          <KeyRound className="size-4" />
                        </Button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <p className="label">WhatsApp numbers</p>
              {data.numbers.length === 0 ? <p className="text-sm text-slate-500">None linked yet.</p> : (
                <ul className="space-y-1.5 text-sm">
                  {data.numbers.map((n) => (
                    <li key={n.id} className="flex items-center justify-between gap-2">
                      <span className="truncate">{n.phone ? `+${n.phone}` : n.name}</span>
                      <Badge tone={n.status === 'ready' ? 'green' : 'amber'}>{n.status}</Badge>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <div>
            <p className="label">Recent activity</p>
            {data.activity.length === 0 ? <p className="text-sm text-slate-500">Nothing yet.</p> : (
              <ul className="max-h-56 space-y-1 overflow-y-auto text-sm">
                {data.activity.map((a) => (
                  <li key={a.id} className="flex gap-3">
                    <span className="w-24 shrink-0 text-xs text-slate-400">{timeAgo(a.created_at)}</span>
                    <span className={cx('min-w-0', a.level === 'error' && 'text-rose-600 dark:text-rose-300')}>{a.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Modal>
    <Modal open={Boolean(resetFor)} onClose={() => setResetFor(null)} size="sm" icon={KeyRound} title={`New password for ${resetFor?.name || ''}`}
      footer={<><Button variant="secondary" onClick={() => setResetFor(null)}>Cancel</Button><Button onClick={savePassword} loading={saving} disabled={newPass.length < 8}>Set password</Button></>}>
      <Field label="Temporary password" hint="At least 8 characters. They can change it in Settings → Account. This is recorded in the audit log.">
        <Input value={newPass} onChange={(e) => setNewPass(e.target.value)} autoComplete="new-password" />
      </Field>
    </Modal>
    </>
  );
}

function CreateWorkspace({ open, onClose, onCreated }) {
  const [form, setForm] = useState({ businessName: '', name: '', email: '', password: '' });
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const save = async () => {
    setBusy(true);
    try {
      await api.post('/api/platform/workspaces', form);
      toast(`${form.businessName} created. Share the owner's email and password with them.`);
      setForm({ businessName: '', name: '', email: '', password: '' });
      onCreated();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="New workspace" icon={Plus}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={save} loading={busy}>Create</Button></>}>
      <div className="space-y-4">
        <Field label="Business name"><Input value={form.businessName} onChange={set('businessName')} /></Field>
        <Field label="Owner's name"><Input value={form.name} onChange={set('name')} /></Field>
        <Field label="Owner's email"><Input type="email" value={form.email} onChange={set('email')} /></Field>
        <Field label="Temporary password" hint="At least 8 characters."><Input value={form.password} onChange={set('password')} /></Field>
      </div>
    </Modal>
  );
}

function WorkspacesTab({ data, reload }) {
  const [openId, setOpenId] = useState(null);
  const [creating, setCreating] = useState(false);
  const toast = useToast();
  const confirm = useConfirm();
  const setStatus = async (w, status) => {
    if (status === 'suspended' && !(await confirm({ title: `Suspend ${w.name}?`, description: 'Its people are signed out of the workspace, its API keys stop working and its campaigns pause. Data is kept.', danger: true, confirmLabel: 'Suspend' }))) return;
    try {
      await api.patch(`/api/platform/workspaces/${w.id}`, { status });
      toast(status === 'active' ? `${w.name} re-activated` : `${w.name} suspended`);
      reload();
    } catch (e) {
      toast(e.message, 'error');
    }
  };
  const aiCount = data.list.filter((w) => w.ai?.enabled).length;
  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Workspaces" value={data.workspaces.total} sub={`${data.workspaces.active} active · ${data.workspaces.suspended} suspended`} icon={Building2} />
        <Stat label="AI enabled" value={aiCount} sub={data.signupMode === 'closed' ? 'Sign-ups closed' : 'Self sign-ups open'} icon={Bot} tone="amber" />
        <Stat label="People" value={data.accounts} sub="Across all workspaces" icon={Users} tone="violet" />
        <Stat label="Messages today" value={data.messagesToday} sub={`${data.engine.ready}/${data.engine.numbers} numbers connected`} icon={MessagesSquare} tone="sky" />
      </div>
      {!data.engine.online && (
        <Callout tone="red" icon={Server} title="The WhatsApp engine is offline">
          {data.engine.error || 'Not reachable.'} Engine address: <span className="font-mono">{data.engine.url}</span>
        </Callout>
      )}
      <Card>
        <CardHeader title="All workspaces" description="Every business using this WaBridge server." icon={Building2}
          action={<Button size="sm" icon={Plus} onClick={() => setCreating(true)}>New workspace</Button>} />
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-sm">
            <thead>
              <tr className="border-b border-slate-100 text-left text-xs font-semibold text-slate-500 dark:border-ink-700">
                <th className="px-5 py-3">Workspace</th>
                <th className="px-3 py-3">Owner</th>
                <th className="px-3 py-3">Status</th>
                <th className="px-3 py-3">LLM / AI</th>
                <th className="px-3 py-3 text-right">Numbers</th>
                <th className="px-3 py-3 text-right">Chats</th>
                <th className="px-3 py-3 text-right">Today</th>
                <th className="px-3 py-3">Last message</th>
                <th className="px-5 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-ink-700">
              {data.list.map((w) => (
                <tr key={w.id} className="align-middle">
                  <td className="px-5 py-3">
                    <button onClick={() => setOpenId(w.id)} className="text-left font-semibold hover:text-brand-600 hover:underline">{w.name}</button>
                    {w.isYours && <Badge tone="brand" className="ml-2">yours</Badge>}
                    <p className="text-xs text-slate-400">{w.members} {w.members === 1 ? 'person' : 'people'} · {w.contacts} contacts{w.aiDraftsPending ? ` · ${w.aiDraftsPending} AI drafts` : ''}{w.campaignsRunning ? ` · ${w.campaignsRunning} campaign running` : ''}</p>
                  </td>
                  <td className="px-3 py-3">
                    {w.owner ? (
                      <>
                        <p className="truncate">{w.owner.name}</p>
                        <p className="truncate text-xs text-slate-400">{w.owner.email}</p>
                        {w.owner.lastLogin && <p className="truncate text-[11px] text-slate-400">Last login {timeAgo(w.owner.lastLogin)}</p>}
                      </>
                    ) : <span className="text-slate-400">—</span>}
                  </td>
                  <td className="px-3 py-3"><Badge tone={STATUS[w.status]?.tone || 'slate'}>{STATUS[w.status]?.label || w.status}</Badge></td>
                  <td className="px-3 py-3 text-xs">
                    {w.ai?.enabled ? (
                      <Badge tone="violet">{w.ai.provider || 'auto'}{w.ai.model ? ` · ${w.ai.model}` : ''}</Badge>
                    ) : (
                      <span className="text-slate-400">Disabled</span>
                    )}
                  </td>
                  <td className="px-3 py-3 text-right tabular-nums">{w.numbers.ready}/{w.numbers.total}</td>
                  <td className="px-3 py-3 text-right tabular-nums">{w.conversations.total}</td>
                  <td className="px-3 py-3 text-right tabular-nums">{w.messages.inToday + w.messages.outToday}</td>
                  <td className="px-3 py-3 text-xs text-slate-500">{w.lastMessageAt ? timeAgo(w.lastMessageAt) : 'never'}</td>
                  <td className="px-5 py-3">
                    <div className="flex justify-end gap-1.5">
                      {w.status === 'pending' && <Button size="sm" icon={CheckCircle2} onClick={() => setStatus(w, 'active')}>Activate</Button>}
                      {w.status === 'active' && !w.isYours && <Button size="sm" variant="secondary" icon={Eye} onClick={() => viewWorkspace(w, toast)}>View</Button>}
                      {w.status === 'suspended' && <Button size="sm" variant="secondary" icon={PlayCircle} onClick={() => setStatus(w, 'active')}>Re-activate</Button>}
                      {w.status !== 'suspended' && !w.isYours && <Button size="iconSm" variant="ghost" title="Suspend" onClick={() => setStatus(w, 'suspended')}><PauseCircle className="size-4 text-rose-500" /></Button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <WorkspaceDetail id={openId} onClose={() => setOpenId(null)} />
      <CreateWorkspace open={creating} onClose={() => setCreating(false)} onCreated={() => { setCreating(false); reload(); }} />
    </div>
  );
}

function NumbersTab() {
  const { data, loading, reload } = useLoad(() => api.get('/api/platform/numbers'), []);
  const toast = useToast();
  if (loading && !data) return <div className="flex justify-center py-12"><Spinner /></div>;
  const assign = async (n, workspaceId) => {
    try {
      await api.patch(`/api/platform/numbers/${encodeURIComponent(n.id)}`, { workspaceId: workspaceId ? Number(workspaceId) : null });
      toast(workspaceId ? 'Number assigned' : 'Number unassigned');
      reload();
    } catch (e) {
      toast(e.message, 'error');
    }
  };
  return (
    <Card>
      <CardHeader title="WhatsApp numbers" description="Every number on the engine and the workspace it belongs to. A number with no workspace is ignored until you assign it." icon={Smartphone} />
      {data.numbers.length === 0 ? <EmptyState icon={Smartphone} title="No numbers on the engine" description="Numbers appear here when a workspace links one." /> : (
        <ul className="divide-y divide-slate-100 dark:divide-ink-700">
          {data.numbers.map((n) => (
            <li key={n.id} className="flex flex-wrap items-center gap-4 px-5 py-3.5">
              <div className="min-w-48 flex-1">
                <p className="font-semibold">{n.phone ? `+${n.phone}` : n.name}</p>
                <p className="text-xs text-slate-400">{n.name} · {n.status}</p>
              </div>
              {!n.workspaceId && <Badge tone="amber">Unassigned</Badge>}
              <Select value={n.workspaceId || ''} onChange={(e) => assign(n, e.target.value)} className="w-60 py-2" aria-label="Workspace">
                <option value="">No workspace</option>
                {data.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}{w.status !== 'active' ? ` (${w.status})` : ''}</option>)}
              </Select>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function SettingsTab({ data, reload }) {
  const [mode, setMode] = useState(data.signupMode === 'closed' ? 'closed' : 'open');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const save = async () => {
    setBusy(true);
    try {
      await api.put('/api/platform/settings', { signupMode: mode });
      toast('Saved');
      reload();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="max-w-3xl">
      <CardHeader title="Sign-ups" description="Who can create a new workspace on this server." icon={Settings2} />
      <div className="space-y-5 p-5">
        <Field label="New businesses">
          <Select value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="open">Anyone can sign up and start immediately (recommended)</option>
            <option value="closed">Closed; only I create workspaces</option>
          </Select>
        </Field>
        <Callout tone="brand" icon={ShieldCheck}>
          Each workspace has its own database: one business can never see another's chats, contacts or numbers. Server keys (Anthropic, Meta) are used for your own workspace only; other businesses add their own in their Settings.
        </Callout>
        <div className="flex justify-end"><Button onClick={save} loading={busy}>Save</Button></div>
      </div>
    </Card>
  );
}

function AuditTab() {
  const { data, loading } = useLoad(() => api.get('/api/platform/audit'), []);
  if (loading && !data) return <div className="flex justify-center py-12"><Spinner /></div>;
  return (
    <Card>
      <CardHeader title="Audit log" description="Sign-ins, sign-outs, sign-ups, suspensions, dashboard views, failed sign-ins and engine events." icon={ScrollText} />
      <ul className="divide-y divide-slate-100 text-sm dark:divide-ink-700">
        {data.audit.map((a) => (
          <li key={a.id} className="flex flex-wrap gap-x-4 gap-y-1 px-5 py-2.5">
            <span className="w-36 shrink-0 text-xs text-slate-400">{dateTime(a.created_at)}</span>
            <span className={cx('min-w-0 flex-1', a.level === 'error' && 'text-rose-600 dark:text-rose-300', a.level === 'warn' && 'text-amber-700 dark:text-amber-300')}>{a.message}</span>
            {a.workspace_name && <Badge tone="slate">{a.workspace_name}</Badge>}
          </li>
        ))}
      </ul>
    </Card>
  );
}

export default function Platform() {
  const [tab, setTab] = useState('workspaces');
  const { data, loading, error, reload } = useLoad(() => api.get('/api/platform/overview'), []);
  return (
    <div>
      <PageHeader eyebrow="Super admin" title="Platform" description="Every business on this WaBridge server, their activity, and who may sign up." />
      <Tabs className="mb-6" value={tab} onChange={setTab} tabs={[
        { value: 'workspaces', label: 'Workspaces', icon: Building2 },
        { value: 'numbers', label: 'WhatsApp numbers', icon: Smartphone, count: data?.engine.unassigned || null },
        { value: 'settings', label: 'Settings', icon: Settings2 },
        { value: 'audit', label: 'Audit log', icon: ScrollText },
      ]} />
      {error ? <Callout tone="red" title="Could not load">{error.message}</Callout> : loading && !data ? (
        <div className="flex justify-center py-16"><Spinner /></div>
      ) : (
        <>
          {tab === 'workspaces' && <WorkspacesTab data={data} reload={reload} />}
          {tab === 'numbers' && <NumbersTab />}
          {tab === 'settings' && <SettingsTab data={data} reload={reload} />}
          {tab === 'audit' && <AuditTab />}
        </>
      )}
    </div>
  );
}

