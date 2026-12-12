import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Icon } from './icons';
import { cx, IconButton } from './ui';
import { useApi } from '../lib/hooks';
import { L, isFa, setLang } from '../lib/i18n';

/** `perm` is the API permission that opens the section; the menu and the routes use the same list. */
export const NAV = [
  { id: 'dashboard', label: L('داشبورد', 'Dashboard'), icon: 'dashboard', group: 'main' },
  { id: 'users', label: L('کاربران', 'Users'), icon: 'users', group: 'main', perm: 'users.read' },
  { id: 'operators', label: L('اپراتورها', 'Operators'), icon: 'users', group: 'main', perm: 'admins.manage' },
  { id: 'announcements', label: L('اطلاعیه‌ها', 'Announcements'), icon: 'bell', group: 'main', perm: 'admins.manage' },
  { id: 'connections', label: L('اتصال‌های آنلاین', 'Online Connections'), icon: 'activity', group: 'main', perm: 'dashboard.read' },
  { id: 'configurations', label: L('کانفیگ‌ها', 'Configurations'), icon: 'config', group: 'main', perm: 'users.read' },
  { id: 'subscriptions', label: L('اشتراک‌ها', 'Subscriptions'), icon: 'sub', group: 'main', perm: 'users.read' },
  { id: 'protocols', label: L('پروتکل‌ها', 'Protocols'), icon: 'protocol', group: 'net', perm: 'protocols.manage' },
  { id: 'mtproto', label: L('پروکسی تلگرام', 'Telegram Proxy'), icon: 'telegram', group: 'net', perm: 'protocols.manage' },
  { id: 'sudoku', label: L('Sudoku', 'Sudoku'), icon: 'protocol', group: 'net', perm: 'protocols.manage' },
  { id: 'external', label: L('پنل‌های خارجی', 'External Panels'), icon: 'server', group: 'net', perm: 'protocols.manage' },
  { id: 'servers', label: L('سرورها', 'Servers'), icon: 'server', group: 'net', perm: 'servers.manage' },
  { id: 'performance', label: L('بنچمارک و اتصال هوشمند', 'Benchmark & Smart'), icon: 'analytics', group: 'net', perm: 'servers.manage' },
  { id: 'analytics', label: L('آمار ترافیک', 'Traffic Analytics'), icon: 'analytics', group: 'ops', perm: 'analytics.read' },
  { id: 'logs', label: L('گزارش فعالیت', 'Activity Logs'), icon: 'activity', group: 'ops', perm: 'logs.read' },
  { id: 'notifications', label: L('اعلان‌ها', 'Notifications'), icon: 'bell', group: 'ops' },
  { id: 'bot', label: L('ربات تلگرام', 'Telegram Bot'), icon: 'bot', group: 'ops', perm: 'bot.manage' },
  { id: 'settings', label: L('تنظیمات', 'Settings'), icon: 'settings', group: 'system', perm: 'settings.write' },
  { id: 'backup', label: L('پشتیبان و بازیابی', 'Backup'), icon: 'download', group: 'system', perm: 'backup.manage' },
  { id: 'update', label: L('به‌روزرسانی', 'Update'), icon: 'upload', group: 'system', perm: 'system.manage' },
  { id: 'monitoring', label: L('مانیتورینگ', 'Monitoring'), icon: 'activity', group: 'system' },
  { id: 'health', label: L('سلامت سیستم', 'System Health'), icon: 'health', group: 'system', perm: 'system.manage' }
];

/** An operator sees exactly three things: its dashboard, "my users" and the history of its own actions. */
export const OPERATOR_NAV = ['dashboard', 'users', 'my-history'];
const GROUPS = [
  { id: 'main', label: L('مدیریت', 'Manage') },
  { id: 'net', label: L('شبکه', 'Network') },
  { id: 'ops', label: L('پایش', 'Monitor') },
  { id: 'system', label: L('سیستم', 'System') }
];
const MOBILE_NAV = ['dashboard', 'users', 'subscriptions', 'protocols'];

export function useTheme(): [string, () => void] {
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem('arshia-theme') || 'dark';
    } catch {
      return 'dark';
    }
  });
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem('arshia-theme', theme);
    } catch {
      /* ignore */
    }
  }, [theme]);
  return [theme, () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))];
}

function Logo({ version, collapsed }: { version?: string; collapsed?: boolean }) {
  return (
    <div className="flex items-center gap-2.5">
      <img src="favicon.svg" alt="" className="h-9 w-9 rounded-xl shadow-lg shadow-accent/20" />
      {!collapsed && (
        <div className="min-w-0 leading-tight">
          <div className="ltr truncate text-[15px] font-bold">Arshia-Panel</div>
          <div className="ltr text-[10px] text-muted">Multi-protocol{version ? ` · v${version}` : ''}</div>
        </div>
      )}
    </div>
  );
}

export function Layout(p: { route: string; onNavigate: (r: string) => void; children: ReactNode; username: string; role: string; online: boolean; onLogout: () => void; version?: string; permissions: string[] }) {
  const [theme, toggleTheme] = useTheme();
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('arshia-collapsed') === '1');
  const notes = useApi<{ unread: number }>('/api/admin/notifications', { interval: 60_000 });
  useEffect(() => localStorage.setItem('arshia-collapsed', collapsed ? '1' : '0'), [collapsed]);
  const go = (id: string) => {
    p.onNavigate(id);
    setOpen(false);
  };
  const isOp = p.role === 'operator';
  // hidden menus are a convenience only: every API behind them checks the role and the ownership
  const items = NAV.filter((n) => (isOp ? OPERATOR_NAV.includes(n.id) : !n.perm || p.permissions.includes(n.perm)));
  const nav = (
    <nav className="flex flex-col gap-4 px-3" aria-label="menu">
      {GROUPS.map((g) => (
        <div key={g.id}>
          {!collapsed && <div className="mb-1 px-3 text-[10.5px] font-semibold uppercase tracking-wider text-muted/70">{g.label}</div>}
          <div className="flex flex-col gap-0.5">
            {items.filter((n) => n.group === g.id).map((n) => (
              <button
                key={n.id}
                title={n.label}
                onClick={() => go(n.id)}
                className={cx('relative flex items-center gap-3 rounded-xl px-3 py-2 text-[13.5px] transition', p.route === n.id ? 'bg-gradient-to-l from-accent/15 to-transparent font-semibold text-accent' : 'text-muted hover:bg-panel2 hover:text-fg')}
              >
                {p.route === n.id && <span className={cx('absolute inset-y-1.5 w-[3px] rounded-full bg-accent', isFa ? 'right-0' : 'left-0')} aria-hidden />}
                <Icon name={n.icon} className="h-[18px] w-[18px] shrink-0" />
                {!collapsed && <span className="truncate">{isOp && n.id === 'users' ? L('کاربران من', 'My users') : n.label}</span>}
                {!collapsed && n.id === 'notifications' && !!notes.data?.unread && <span className="ms-auto rounded-full bg-accent px-1.5 text-[10px] font-bold text-black">{notes.data.unread}</span>}
              </button>
            ))}
          </div>
        </div>
      ))}
    </nav>
  );
  const foot = (
    <div className="mt-auto space-y-2 border-t border-line p-3 text-xs">
      {!collapsed && (
        <div className="flex items-center justify-between px-1">
          <span className="truncate">
            {p.username} <span className="text-muted">· {p.role}</span>
          </span>
          <span className={cx('h-2 w-2 rounded-full', p.online ? 'bg-ok' : 'bg-bad')} title={p.online ? 'online' : 'offline'} />
        </div>
      )}
      <div className={cx('flex gap-1', collapsed && 'flex-col')}>
        <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} label={L('تم', 'Theme')} onClick={toggleTheme} />
        <button className="rounded-lg px-2 text-xs text-muted hover:bg-panel2 hover:text-fg" onClick={() => setLang(isFa ? 'en' : 'fa')}>
          {isFa ? 'EN' : 'فا'}
        </button>
        <IconButton icon="logout" label={L('خروج', 'Log out')} onClick={p.onLogout} />
      </div>
    </div>
  );
  return (
    <div className="flex min-h-screen">
      <aside className={cx('sticky top-0 hidden h-screen shrink-0 flex-col border-line/60 bg-side/70 backdrop-blur-xl lg:flex', isFa ? 'border-l' : 'border-r', collapsed ? 'w-[76px]' : 'w-64')}>
        <div className="flex items-center justify-between px-4 py-4">
          <Logo version={p.version} collapsed={collapsed} />
          {!collapsed && <IconButton icon="chevron" label={L('جمع کردن', 'Collapse')} onClick={() => setCollapsed(true)} />}
        </div>
        {collapsed && (
          <div className="px-3 pb-2">
            <IconButton icon="menu" label={L('باز کردن', 'Expand')} onClick={() => setCollapsed(false)} />
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto pb-4">{nav}</div>
        {foot}
      </aside>
      {open && (
        <div className="fixed inset-0 z-50 lg:hidden" onClick={() => setOpen(false)}>
          <div className="absolute inset-0 bg-black/60" />
          <aside className={cx('absolute inset-y-0 flex w-72 flex-col bg-side/95 backdrop-blur-xl animate-fadeIn', isFa ? 'right-0' : 'left-0')} onClick={(e) => e.stopPropagation()}>
            <div className="px-4 py-4">
              <Logo version={p.version} />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">{nav}</div>
            {foot}
          </aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex items-center gap-3 border-b border-line/60 bg-bg/70 px-4 py-3 backdrop-blur-xl lg:hidden">
          <IconButton icon="menu" label="menu" onClick={() => setOpen(true)} />
          <Logo version={p.version} />
        </header>
        {!p.online && <div className="bg-bad/15 px-4 py-2 text-center text-xs text-bad">{L('ارتباط با سرور قطع است؛ اطلاعات قبلی نمایش داده می‌شود.', 'Connection lost — showing the last loaded data.')}</div>}
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 pb-24 pt-5 lg:px-8 lg:pb-10 animate-fadeIn">{p.children}</main>
        <nav className="fixed inset-x-3 bottom-3 z-30 flex rounded-2xl border border-line/70 bg-side/80 pb-[env(safe-area-inset-bottom)] shadow-2xl shadow-black/40 backdrop-blur-xl lg:hidden">
          {MOBILE_NAV.filter((id) => items.some((n) => n.id === id)).map((id) => {
            const n = NAV.find((x) => x.id === id)!;
            return (
              <button key={id} onClick={() => go(id)} className={cx('flex flex-1 flex-col items-center gap-0.5 whitespace-nowrap py-2.5 text-[10.5px]', p.route === id ? 'text-accent drop-shadow-[0_0_6px_rgb(var(--accent)/.6)]' : 'text-muted')}>
                <Icon name={n.icon} className="h-5 w-5" />
                {n.label}
              </button>
            );
          })}
          <button onClick={() => setOpen(true)} className="flex flex-col items-center gap-0.5 whitespace-nowrap py-2.5 text-[10.5px] text-muted">
            <Icon name="dots" className="h-5 w-5" />
            {L('بیشتر', 'More')}
          </button>
        </nav>
      </div>
    </div>
  );
}
