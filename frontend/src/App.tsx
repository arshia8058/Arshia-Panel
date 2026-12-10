import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { get, post, onUnauthorized } from './lib/api';
import { useHashRoute } from './lib/hooks';
import { Layout, NAV } from './components/Layout';
import { ConfirmProvider, Loading, ToastProvider } from './components/ui';
import { L } from './lib/i18n';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';

// Every page except the dashboard is its own chunk, fetched when first opened (first load ships only what it shows).
const UsersPage = lazy(() => import('./pages/Users').then((m) => ({ default: m.UsersPage })));
const ConnectionsPage = lazy(() => import('./pages/Connections').then((m) => ({ default: m.ConnectionsPage })));
const ConfigurationsPage = lazy(() => import('./pages/Configurations').then((m) => ({ default: m.ConfigurationsPage })));
const SubscriptionsPage = lazy(() => import('./pages/Subscriptions').then((m) => ({ default: m.SubscriptionsPage })));
const ProtocolsPage = lazy(() => import('./pages/Protocols').then((m) => ({ default: m.ProtocolsPage })));
const MtprotoPage = lazy(() => import('./pages/Mtproto').then((m) => ({ default: m.MtprotoPage })));
const ServersPage = lazy(() => import('./pages/Servers').then((m) => ({ default: m.ServersPage })));
const AnalyticsPage = lazy(() => import('./pages/Analytics').then((m) => ({ default: m.AnalyticsPage })));
const LogsPage = lazy(() => import('./pages/Logs').then((m) => ({ default: m.LogsPage })));
const BotPage = lazy(() => import('./pages/Bot').then((m) => ({ default: m.BotPage })));
const SettingsPage = lazy(() => import('./pages/Settings').then((m) => ({ default: m.SettingsPage })));
const PerformancePage = lazy(() => import('./pages/Performance').then((m) => ({ default: m.PerformancePage })));
const MonitoringPage = lazy(() => import('./pages/Monitoring').then((m) => ({ default: m.MonitoringPage })));
const HealthPage = lazy(() => import('./pages/Health').then((m) => ({ default: m.HealthPage })));

export interface AuthStatus {
  setupRequired: boolean;
  authenticated: boolean;
  username: string | null;
  role: string | null;
  permissions: string[];
  instanceName: string;
  version: string;
}

export function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [online, setOnline] = useState(true);
  const [route, navigate] = useHashRoute();

  const refresh = useCallback(async () => {
    try {
      setStatus(await get<AuthStatus>('/api/auth/status'));
      setOnline(true);
    } catch {
      setOnline(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const off = onUnauthorized(() => refresh());
    const t = setInterval(async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        await get('/healthz');
        setOnline(true);
      } catch {
        setOnline(false);
      }
    }, 20_000);
    return () => {
      off();
      clearInterval(t);
    };
  }, [refresh]);

  useEffect(() => {
    if (status?.instanceName) document.title = `${NAV.find((n) => n.id === route)?.label ?? ''} · ${status.instanceName}`;
  }, [route, status?.instanceName]);

  if (!status) return <div className="flex min-h-screen items-center justify-center">{online ? <Loading /> : <div className="text-sm text-bad">{L('ارتباط با سرور برقرار نشد…', 'Cannot reach the server…')}</div>}</div>;

  return (
    <ToastProvider>
      <ConfirmProvider>
        {!status.authenticated ? (
          <LoginPage setup={status.setupRequired} instanceName={status.instanceName} onDone={refresh} />
        ) : (
          <Layout
            route={route}
            onNavigate={navigate}
            username={status.username ?? ''}
            role={status.role ?? ''}
            permissions={status.permissions}
            online={online}
            version={status.version}
            onLogout={async () => {
              try {
                await post('/api/auth/logout');
              } finally {
                refresh();
              }
            }}
          >
            <Suspense fallback={<Loading />}>
              <Page route={route} navigate={navigate} can={(p) => status.permissions.includes(p)} onChanged={refresh} />
            </Suspense>
          </Layout>
        )}
      </ConfirmProvider>
    </ToastProvider>
  );
}

export type Can = (perm: string) => boolean;

function Page({ route, navigate, can, onChanged }: { route: string; navigate: (r: string) => void; can: Can; onChanged: () => void }) {
  switch (route) {
    case 'users':
      return <UsersPage can={can} />;
    case 'connections':
      return <ConnectionsPage can={can} />;
    case 'configurations':
      return <ConfigurationsPage can={can} />;
    case 'subscriptions':
      return <SubscriptionsPage can={can} />;
    case 'protocols':
      return <ProtocolsPage can={can} />;
    case 'mtproto':
      return <MtprotoPage can={can} />;
    case 'servers':
      return <ServersPage can={can} />;
    case 'analytics':
      return <AnalyticsPage />;
    case 'logs':
      return <LogsPage can={can} />;
    case 'bot':
      return <BotPage can={can} />;
    case 'settings':
      return <SettingsPage can={can} onChanged={onChanged} />;
    case 'health':
      return <HealthPage can={can} />;
    case 'performance':
      return <PerformancePage can={can} />;
    case 'monitoring':
      return <MonitoringPage />;
    default:
      return <DashboardPage navigate={navigate} />;
  }
}
