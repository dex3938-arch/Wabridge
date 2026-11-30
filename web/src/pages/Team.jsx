import { useMemo, useState } from 'react';
import { UserCog, Plus, ShieldCheck, Trash2, KeyRound, MessagesSquare, Lock, Search, Crown } from 'lucide-react';
import { api } from '../lib/api.js';
import { useLoad, useToast, useAuth, access } from '../lib/app.jsx';
import { Avatar, Badge, Button, Callout, Card, EmptyState, Field, Input, Modal, PageHeader, Select, Toggle, useConfirm, Spinner } from '../components/ui.jsx';
import { phonePretty, timeAgo } from '../lib/format.js';

const ROLE_LABEL = { owner: 'Owner', admin: 'Admin', agent: 'Agent' };

// Pick which chats one member can see. Everything else stays hidden from them, server-side.
function ShareChatsModal({ member, onClose, onSaved }) {
  const { data, loading } = useLoad(() => (member ? api.get(`/api/team/${member.id}/chats`) : Promise.resolve(null)), [member?.id]);
  const [picked, setPicked] = useState(null);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const selected = picked ?? new Set((data?.chats || []).filter((c) => c.shared).map((c) => c.id));
  const chats = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (data?.chats || []).filter((c) => !term || `${c.name || ''} ${c.phone || ''} ${c.last_message || ''}`.toLowerCase().includes(term));
  }, [data, q]);
  const toggle = (id) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  const save = async () => {
    setBusy(true);
    try {
      const out = await api.put(`/api/team/${member.id}/chats`, { conversationIds: [...selected] });
      toast(`${member.name} now sees ${out.shared} chat${out.shared === 1 ? '' : 's'}`);
      onSaved();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={Boolean(member)} onClose={onClose} title={`Chats ${member?.name || ''} can see`} icon={MessagesSquare}
      footer={<><span className="mr-auto text-sm text-slate-500">{selected.size} selected</span><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={save} loading={busy}>Save</Button></>}>
      <div className="space-y-3">
        <p className="text-sm text-slate-500">Only the chats you tick appear in their inbox. New customers stay hidden from them until you share the chat.</p>
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, number, message" className="pl-9" />
        </div>
        {loading && !data ? (
          <div className="flex justify-center py-10"><Spinner /></div>
        ) : chats.length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-500">No chats yet.</p>
        ) : (
          <ul className="max-h-[50vh] divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200 dark:divide-ink-700 dark:border-ink-700">
            {chats.map((c) => (
              <li key={c.id}>
                <label className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-slate-50 dark:hover:bg-ink-800">
                  <input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} className="size-4 accent-emerald-600" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">{c.name || phonePretty(c.phone) || 'Unknown'}</p>
                    <p className="truncate text-xs text-slate-500">{c.last_message || 'No messages yet'}</p>
                  </div>
                  {c.last_at && <span className="shrink-0 text-[11px] text-slate-400">{timeAgo(c.last_at)}</span>}
                </label>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}

export default function Team() {
  const { user } = useAuth();
  const { isOwner } = access(user);
  const { data, loading, reload } = useLoad(() => api.get('/api/team'), []);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: '', email: '', password: '', role: 'agent', chatScope: 'selected' });
  const [resetFor, setResetFor] = useState(null);
  const [sharingFor, setSharingFor] = useState(null);
  const [newPass, setNewPass] = useState('');
  const toast = useToast();
  const confirm = useConfirm();

  const add = async () => {
    try {
      await api.post('/api/team', form);
      toast(`${form.name} added. Share their email and password with them, then choose which chats they can see.`);
      setAdding(false);
      setForm({ name: '', email: '', password: '', role: 'agent', chatScope: 'selected' });
      reload();
    } catch (e) {
      toast(e.message, 'error');
    }
  };
  const update = async (u, patch) => {
    try {
      await api.put(`/api/team/${u.id}`, patch);
      reload();
    } catch (e) {
      toast(e.message, 'error');
    }
  };

  return (
    <div>
      <PageHeader eyebrow="Admin" title="Team"
        description={isOwner ? 'Add people and decide which chats each one can see. Nobody sees your whole inbox unless you allow it.' : 'People in this workspace.'}
        actions={isOwner && <Button icon={Plus} onClick={() => setAdding(true)}>Add teammate</Button>} />
      {isOwner && (
        <Callout tone="brand" icon={Lock} className="mb-6 max-w-3xl">
          Admins and agents see <b>only the chats you share</b> with them (Manage chats, or assign a chat to them in the inbox). Give someone <b>All chats</b> only if they should read every conversation.
        </Callout>
      )}
      <Card>
        {loading && !data ? <div className="flex justify-center py-16"><Spinner /></div> : !data?.users?.length ? (
          <EmptyState icon={UserCog} title="Just you so far" description="Add a teammate to share chats with them." />
        ) : (
          <ul className="divide-y divide-slate-100 dark:divide-ink-700">
            {data.users.map((u) => {
              const owner = u.role === 'owner';
              return (
                <li key={u.id} className="flex flex-wrap items-center gap-4 px-5 py-4">
                  <Avatar name={u.name} />
                  <div className="min-w-48 flex-1">
                    <p className="flex items-center gap-2 font-semibold">
                      {u.name} {u.id === user.id && <span className="text-xs font-normal text-slate-400">(you)</span>}
                      {owner && <Badge tone="brand"><Crown className="size-3" /> Owner</Badge>}
                    </p>
                    {isOwner ? (
                      <p className="text-sm text-slate-500">
                        {u.email} · {u.last_login ? `active ${timeAgo(u.last_login)}` : 'never signed in'}
                        {!owner && <> · {u.chatScope === 'all' ? 'sees all chats' : `${u.sharedChats} shared chat${u.sharedChats === 1 ? '' : 's'}`}</>}
                      </p>
                    ) : (
                      <p className="text-sm text-slate-500">{ROLE_LABEL[u.role] || u.role}</p>
                    )}
                  </div>
                  {isOwner && !owner ? (
                    <>
                      <Select value={u.role} onChange={(e) => update(u, { role: e.target.value })} className="w-28 py-2" aria-label="Role">
                        <option value="agent">Agent</option>
                        <option value="admin">Admin</option>
                      </Select>
                      <Select value={u.chatScope} onChange={(e) => update(u, { chatScope: e.target.value })} className="w-44 py-2" aria-label="Chat access">
                        <option value="selected">Only chats I share</option>
                        <option value="all">All chats</option>
                      </Select>
                      <Button size="sm" variant="secondary" icon={MessagesSquare} onClick={() => setSharingFor(u)} disabled={u.chatScope === 'all'} title={u.chatScope === 'all' ? 'This person already sees every chat' : 'Choose their chats'}>
                        Manage chats
                      </Button>
                      <Toggle checked={Boolean(u.active)} onChange={(v) => update(u, { active: v })} />
                      <Button size="iconSm" variant="ghost" title="Reset password" onClick={() => setResetFor(u)}><KeyRound className="size-4" /></Button>
                      <Button size="iconSm" variant="ghost" title="Remove" onClick={async () => { if (await confirm({ title: `Remove ${u.name}?`, description: 'They lose access immediately.', danger: true, confirmLabel: 'Remove' })) { try { await api.del(`/api/team/${u.id}`); reload(); } catch (e) { toast(e.message, 'error'); } } }}><Trash2 className="size-4 text-rose-500" /></Button>
                    </>
                  ) : !owner && (
                    <Badge tone={u.role === 'admin' ? 'brand' : 'slate'}>{u.role === 'admin' ? <ShieldCheck className="size-3" /> : null}{ROLE_LABEL[u.role] || u.role}</Badge>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Modal open={adding} onClose={() => setAdding(false)} title="Add teammate" icon={UserCog}
        footer={<><Button variant="secondary" onClick={() => setAdding(false)}>Cancel</Button><Button onClick={add}>Add</Button></>}>
        <div className="space-y-4">
          <Field label="Name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="Email"><Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
          <Field label="Temporary password" hint="At least 8 characters. They can change it in Settings → Account."><Input type="text" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></Field>
          <Field label="Role">
            <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              <option value="agent">Agent — replies in the chats you share</option>
              <option value="admin">Admin — also numbers, contacts, campaigns, settings</option>
            </Select>
          </Field>
          <Field label="Chat access" hint="You can change this any time.">
            <Select value={form.chatScope} onChange={(e) => setForm({ ...form, chatScope: e.target.value })}>
              <option value="selected">Only chats I share (recommended)</option>
              <option value="all">All chats</option>
            </Select>
          </Field>
        </div>
      </Modal>
      <Modal open={Boolean(resetFor)} onClose={() => setResetFor(null)} title={`Reset password for ${resetFor?.name}`} icon={KeyRound} size="sm"
        footer={<><Button variant="secondary" onClick={() => setResetFor(null)}>Cancel</Button><Button onClick={async () => { await update(resetFor, { password: newPass }); toast('Password updated'); setResetFor(null); setNewPass(''); }} disabled={newPass.length < 8}>Save</Button></>}>
        <Field label="New password"><Input value={newPass} onChange={(e) => setNewPass(e.target.value)} /></Field>
      </Modal>
      {sharingFor && <ShareChatsModal member={sharingFor} onClose={() => setSharingFor(null)} onSaved={() => { setSharingFor(null); reload(); }} />}
    </div>
  );
}
