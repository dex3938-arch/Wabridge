import { StrictMode, useEffect, useState, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import './index.css';
import { api } from './lib/api.js';
import { AuthContext, ToastProvider, connectLive, disconnectLive, useAuth, access } from './lib/app.jsx';
import { Button, ConfirmProvider, Logo, Spinner } from './components/ui.jsx';
import Layout from './components/Layout.jsx';
import AuthPage from './pages/Auth.jsx';

const Overview = lazy(() => import('./pages/Overview.jsx'));
const Inbox = lazy(() => import('./pages/Inbox.jsx'));
const Contacts = lazy(() => import('./pages/Contacts.jsx'));
const Campaigns = lazy(() => import('./pages/Campaigns.jsx'));
const CampaignEditor = lazy(() => import('./pages/CampaignEditor.jsx'));
const CampaignDetail = lazy(() => import('./pages/CampaignDetail.jsx'));
const Automations = lazy(() => import('./pages/Automations.jsx'));
const Templates = lazy(() => import('./pages/Templates.jsx'));
const Numbers = lazy(() => import('./pages/Numbers.jsx'));
const Integrations = lazy(() => import('./pages/Integrations.jsx'));
const Explorer = lazy(() => import('./pages/Explorer.jsx'));
const Team = lazy(() => import('./pages/Team.jsx'));
const Activity = lazy(() => import('./pages/Activity.jsx'));
const SettingsPage = lazy(() => import('./pages/Settings.jsx'));
const Platform = lazy(() => import('./pages/Platform.jsx'));

const Loading = () => (
  <div className="flex h-full min-h-[60vh] items-center justify-center">
    <Spinner className="size-7" />
  </div>
);

// Agents only work in the chats shared with them, so their home is the inbox.
function Home() {
  const { user } = useAuth();
  return access(user).isAgent ? <Navigate to="/inbox" replace /> : <Overview />;
}

// Pages for the owner and admins; agents are sent to their inbox (the server refuses their data anyway).
function AdminOnly({ children }) {
  const { user } = useAuth();
  return access(user).isAdmin ? children : <Navigate to="/inbox" replace />;
}
function SuperAdminOnly({ children }) {
  const { user } = useAuth();
  const a = access(user);
  return a.isSuperAdmin && !a.viewing ? children : <Navigate to="/" replace />;
}

// A workspace that signed up and is waiting for the super admin, or was suspended.
function WorkspaceOnHold({ user, onSignOut }) {
  const pending = user.workspaceStatus === 'pending';
  return (
    <div className="flex min-h-full items-center justify-center px-5 py-12">
      <div className="w-full max-w-md text-center">
        <Logo className="mx-auto size-12" />
        <h1 className="mt-6 text-2xl font-extrabold tracking-tight">{pending ? 'Thanks for signing up' : 'Workspace suspended'}</h1>
        <p className="mt-3 text-slate-600 dark:text-slate-300">
          {pending
            ? `${user.workspaceName} is waiting for approval. You can sign in again once the administrator approves it.`
            : `${user.workspaceName} is paused by the administrator. Your data is safe; contact them to re-activate it.`}
        </p>
        <Button variant="secondary" className="mt-8" onClick={onSignOut}>Sign out</Button>
      </div>
    </div>
  );
}

function App() {
  const [state, setState] = useState({ loading: true, user: null, setupRequired: false, signupMode: 'approval' });
  const navigate = useNavigate();

  useEffect(() => {
    api
      .get('/api/auth/state')
      .then((s) => setState({ loading: false, user: s.user, setupRequired: s.setupRequired, signupMode: s.signupMode }))
      .catch(() => setState({ loading: false, user: null, setupRequired: false, signupMode: 'approval' }));
    const out = () => {
      disconnectLive();
      setState((s) => ({ ...s, user: null }));
      navigate('/login');
    };
    window.addEventListener('wb:signed-out', out);
    return () => window.removeEventListener('wb:signed-out', out);
  }, [navigate]);

  const active = state.user && (state.user.workspaceStatus === 'active' || state.user.viewing);
  useEffect(() => {
    if (active) connectLive();
  }, [active, state.user?.id, state.user?.viewing?.id]);

  if (state.loading) return <Loading />;
  const setUser = (user) => {
    disconnectLive();
    setState((s) => ({ ...s, user, setupRequired: false }));
  };
  const signOut = async () => {
    await api.post('/api/auth/logout').catch(() => {});
    disconnectLive();
    setState((s) => ({ ...s, user: null, setupRequired: false }));
    window.location.href = '/';
  };
  if (state.user && !active && window.location.pathname !== '/signup') {
    return <WorkspaceOnHold user={state.user} onSignOut={signOut} />;
  }

  return (
    <AuthContext.Provider value={{ user: state.user, setUser }}>
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route
            path="/login"
            element={state.user ? <Navigate to="/" replace /> : <AuthPage mode={state.setupRequired ? 'setup' : 'login'} signupMode={state.signupMode} onDone={setUser} />}
          />
          <Route
            path="/signup"
            element={
              state.signupMode === 'closed' || state.setupRequired ? (
                <Navigate to={state.user ? '/' : '/login'} replace />
              ) : (
                <AuthPage mode="signup" signupMode={state.signupMode} currentUser={state.user} onDone={setUser} />
              )
            }
          />
          <Route element={state.user ? <Layout key={`${state.user.id}:${state.user.viewing?.id || 0}`} /> : <Navigate to="/login" replace />}>
            <Route index element={<Home />} />
            <Route path="platform" element={<SuperAdminOnly><Platform /></SuperAdminOnly>} />
            <Route path="inbox" element={<Inbox />} />
            <Route path="inbox/:id" element={<Inbox />} />
            <Route path="contacts" element={<AdminOnly><Contacts /></AdminOnly>} />
            <Route path="campaigns" element={<AdminOnly><Campaigns /></AdminOnly>} />
            <Route path="campaigns/new" element={<AdminOnly><CampaignEditor /></AdminOnly>} />
            <Route path="campaigns/:id/edit" element={<AdminOnly><CampaignEditor /></AdminOnly>} />
            <Route path="campaigns/:id" element={<AdminOnly><CampaignDetail /></AdminOnly>} />
            <Route path="automations" element={<AdminOnly><Automations /></AdminOnly>} />
            <Route path="templates" element={<Templates />} />
            <Route path="numbers" element={<AdminOnly><Numbers /></AdminOnly>} />
            <Route path="integrations" element={<AdminOnly><Integrations /></AdminOnly>} />
            <Route path="explorer" element={<SuperAdminOnly><Explorer /></SuperAdminOnly>} />
            <Route path="team" element={<AdminOnly><Team /></AdminOnly>} />
            <Route path="activity" element={<AdminOnly><Activity /></AdminOnly>} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </Suspense>
    </AuthContext.Provider>
  );
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter>
      <ToastProvider>
        <ConfirmProvider>
          <App />
        </ConfirmProvider>
      </ToastProvider>
    </BrowserRouter>
  </StrictMode>,
);
