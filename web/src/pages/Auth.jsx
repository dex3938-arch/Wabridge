import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { MessagesSquare, Megaphone, Bot, ShieldCheck, ArrowRight } from 'lucide-react';
import { api } from '../lib/api.js';
import { Button, Field, Input, Logo } from '../components/ui.jsx';

const FEATURES = [
  { icon: MessagesSquare, title: 'Team inbox', text: 'Every WhatsApp number in one shared, real-time inbox.' },
  { icon: Megaphone, title: 'Safe campaigns', text: 'Random gaps, daily caps, quiet hours and opt-out handling built in.' },
  { icon: Bot, title: 'Automations + AI', text: 'Keyword rules, welcome & away messages, and Gemini, Groq or Claude AI replies.' },
  { icon: ShieldCheck, title: 'Private by design', text: 'Every business gets its own workspace, and your team sees only the chats you share.' },
];

export default function AuthPage({ mode, signupMode = 'approval', currentUser = null, onDone }) {
  const [form, setForm] = useState({ name: '', email: '', password: '', businessName: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const setup = mode === 'setup';
  const signup = mode === 'signup';
  const creating = setup || signup;
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const out = await api.post(setup ? '/api/auth/setup' : signup ? '/api/auth/signup' : '/api/auth/login', form);
      onDone(out.user);
      navigate(creating ? '/numbers' : '/');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid min-h-full lg:grid-cols-[1.05fr_1fr]">
      <section className="relative hidden overflow-hidden bg-ink-900 p-12 text-white lg:flex lg:flex-col">
        <div className="pointer-events-none absolute -top-40 -left-32 size-[520px] rounded-full bg-brand-600/30 blur-3xl" />
        <div className="pointer-events-none absolute -right-24 bottom-0 size-[420px] rounded-full bg-cyan-500/20 blur-3xl" />
        <div className="relative flex items-center gap-3">
          <Logo className="size-10" ring="#34d399" />
          <span className="text-2xl font-extrabold tracking-tight">WaBridge</span>
        </div>
        <div className="relative mt-auto max-w-lg">
          <h1 className="text-4xl leading-[1.1] font-extrabold tracking-tight">
            Run all your WhatsApp conversations from <span className="bg-gradient-to-r from-brand-300 to-cyan-300 bg-clip-text text-transparent">one calm place.</span>
          </h1>
          <div className="mt-10 grid gap-5">
            {FEATURES.map((f) => (
              <div key={f.title} className="flex gap-4">
                <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-white/10 ring-1 ring-white/10">
                  <f.icon className="size-5 text-cyan-300" />
                </span>
                <div>
                  <p className="font-bold">{f.title}</p>
                  <p className="text-sm text-slate-300">{f.text}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
        <p className="relative mt-12 text-xs text-slate-500">Independent software. Not affiliated with WhatsApp or Meta.</p>
      </section>

      <section className="flex items-center justify-center px-5 py-12">
        <form onSubmit={submit} className="w-full max-w-sm">
          <div className="mb-8 flex items-center gap-2.5 lg:hidden">
            <Logo className="size-9" />
            <span className="text-xl font-extrabold tracking-tight">WaBridge</span>
          </div>
          <h2 className="text-2xl font-extrabold tracking-tight">{creating ? 'Create your workspace' : 'Welcome back'}</h2>
          {(signup || mode === 'login') && currentUser && (
            <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
              Currently signed in as <b>{currentUser.email}</b>. {signup ? 'Creating a new workspace' : 'Signing in'} will switch this browser to that account.{' '}
              <Link to="/" className="font-semibold underline">Return to dashboard</Link>
            </div>
          )}
          {signup && signupMode === 'closed' ? (
            <div className="mt-6 space-y-4">
              <p className="rounded-xl bg-slate-100 px-3.5 py-3 text-sm text-slate-700 dark:bg-ink-800 dark:text-slate-300">
                Public sign-ups are closed on this server. Ask the administrator for an account, or sign in below.
              </p>
              <Link to="/login" className="block">
                <Button size="lg" className="w-full">Go to Sign in <ArrowRight className="size-4" /></Button>
              </Link>
            </div>
          ) : (
          <>
          <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400">
            {setup
              ? 'You are the first user, so you run this server.'
              : signup
                ? signupMode === 'approval'
                  ? 'Your workspace is ready as soon as the administrator approves it.'
                  : 'Your own private workspace for your business.'
                : 'Sign in to your WaBridge workspace.'}
          </p>
          <div className="mt-8 space-y-4">
            {creating && (
              <>
                <Field label="Business name">
                  <Input value={form.businessName} onChange={set('businessName')} placeholder="e.g. SmartWebCare" required autoFocus />
                </Field>
                <Field label="Your name">
                  <Input value={form.name} onChange={set('name')} placeholder="Full name" required />
                </Field>
              </>
            )}
            <Field label="Email">
              <Input type="email" value={form.email} onChange={set('email')} placeholder="you@company.com" required autoFocus={!creating} autoComplete="email" />
            </Field>
            <Field label="Password" hint={creating ? 'At least 8 characters.' : undefined}>
              <Input type="password" value={form.password} onChange={set('password')} placeholder="••••••••" required autoComplete={creating ? 'new-password' : 'current-password'} />
            </Field>
            {error && <p className="rounded-xl bg-rose-50 px-3.5 py-2.5 text-sm font-medium text-rose-700 dark:bg-rose-500/10 dark:text-rose-300">{error}</p>}
            <Button type="submit" size="lg" loading={busy} className="w-full">
              {creating ? 'Create workspace' : 'Sign in'} <ArrowRight className="size-4" />
            </Button>
            {!setup && signupMode !== 'closed' && (
              <p className="text-center text-sm text-slate-500 dark:text-slate-400">
                {signup ? 'Already have an account? ' : 'New to WaBridge? '}
                <Link to={signup ? '/login' : '/signup'} className="font-semibold text-brand-600 hover:underline dark:text-brand-400">
                  {signup ? 'Sign in' : 'Create an account'}
                </Link>
              </p>
            )}
          </div>
          </>
          )}
        </form>
      </section>
    </div>
  );
}
