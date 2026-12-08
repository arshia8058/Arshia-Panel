import { useCallback, useEffect, useState } from 'react';
import { get, post, onUnauthorized } from './lib/api';
import { useHashRoute } from './lib/hooks';
import { Layout, NAV } from './components/Layout';
import { ConfirmProvider, Loading, ToastProvider } from './components/ui';
import { L } from './lib/i18n';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { UsersPage } from './pages/Users';
import { ConfigurationsPage } from './pages/Configurations';
import { SubscriptionsPage } from './pages/Subscriptions';
import { ProtocolsPage } from './pages/Protocols';
import { MtprotoPage } from './pages/Mtproto';
import { ServersPage } from './pages/Servers';
import { AnalyticsPage } from './pages/Analytics';
import { LogsPage } from './pages/Logs';
import { BotPage } from './pages/Bot';
import { SettingsPage } from './pages/Settings';
import { HealthPage } from './pages/Health';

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
            <Page route={route} navigate={navigate} can={(p) => status.permissions.includes(p)} onChanged={refresh} />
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
    default:
      return <DashboardPage navigate={navigate} />;
  }
}
