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
  { id: 'devices', label: L('دستگاه‌های متصل', 'Devices'), icon: 'users', group: 'main', perm: 'dashboard.read' },
  { id: 'configurations', label: L('کانفیگ‌ها', 'Configurations'), icon: 'config', group: 'main', perm: 'users.read' },
  { id: 'subscriptions', label: L('اشتراک‌ها', 'Subscriptions'), icon: 'sub', group: 'main', perm: 'users.read' },
  { id: 'protocols', label: L('پروتکل‌ها', 'Protocols'), icon: 'protocol', group: 'net', perm: 'protocols.manage' },
  { id: 'mtproto', label: L('پروکسی تلگرام', 'Telegram Proxy'), icon: 'telegram', group: 'net', perm: 'protocols.manage' },
  { id: 'sudoku', label: L('Sudoku', 'Sudoku'), icon: 'protocol', group: 'net', perm: 'protocols.manage' },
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
  { id: 'main', n: '01', label: L('مدیریت', 'Manage') },
  { id: 'net', n: '02', label: L('شبکه', 'Network') },
  { id: 'ops', n: '03', label: L('پایش', 'Monitor') },
  { id: 'system', n: '04', label: L('سیستم', 'System') }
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

function Logo({ version, collapsed, dense }: { version?: string; collapsed?: boolean; dense?: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <img src="favicon.svg" alt="" className={cx('shrink-0 rounded', dense ? 'h-7 w-7' : 'h-8 w-8')} />
      {!collapsed && (
        <div className="min-w-0 leading-tight">
          <div className="ltr truncate text-[13.5px] font-semibold">Arshia-Panel</div>
          <div className="ltr truncate font-mono text-[8.5px] uppercase tracking-[0.18em] text-muted/80">
            Xray · MTProto{version ? ` · v${version}` : ''}
          </div>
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
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);
  const go = (id: string) => {
    p.onNavigate(id);
    setOpen(false);
  };
  const isOp = p.role === 'operator';
  // hidden menus are a convenience only: every API behind them checks the role and the ownership
  const items = NAV.filter((n) => (isOp ? OPERATOR_NAV.includes(n.id) : !n.perm || p.permissions.includes(n.perm)));
  const nav = (
    <nav className="flex flex-col px-2 pb-2" aria-label="menu">
      {GROUPS.map((g) => (
        <div key={g.id} className="pt-4 first:pt-1">
          <div className={cx('mb-1 flex items-baseline gap-2 px-2', collapsed && 'justify-center px-0')}>
            <span className="font-mono text-[8.5px] tracking-[0.08em] text-muted/45">{g.n}</span>
            {!collapsed && <span className="font-mono text-[9.5px] uppercase tracking-[0.14em] text-muted/70">{g.label}</span>}
          </div>
          <div className="flex flex-col">
            {items.filter((n) => n.group === g.id).map((n) => {
              const active = p.route === n.id;
              return (
                <button
                  key={n.id}
                  title={n.label}
                  onClick={() => go(n.id)}
                  aria-current={active ? 'page' : undefined}
                  className={cx(
                    'relative flex items-center gap-2.5 rounded px-2 text-[12.5px] transition-colors',
                    collapsed ? 'h-9 justify-center' : 'h-8',
                    active ? 'bg-panel2 text-fg' : 'text-muted hover:bg-panel2/60 hover:text-fg'
                  )}
                >
                  {active && <span className="absolute inset-y-1.5 end-0 w-[2px] rounded-sm bg-accent" aria-hidden />}
                  <Icon name={n.icon} className={cx('h-[15px] w-[15px] shrink-0', active ? 'text-accent' : 'text-muted/80')} />
                  {!collapsed && <span className="truncate">{isOp && n.id === 'users' ? L('کاربران من', 'My users') : n.label}</span>}
                  {!collapsed && n.id === 'notifications' && !!notes.data?.unread && (
                    <span className="ms-auto font-mono text-[10px] text-accent">{notes.data.unread}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );
  const foot = (
    <div className="border-t border-line/70 p-2.5">
      {!collapsed && (
        <div className="mb-2 flex items-center gap-2 px-1">
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded bg-panel2 text-[10.5px] font-semibold text-fg/80">
            {p.username.slice(0, 1).toUpperCase()}
          </span>
          <div className="min-w-0 flex-1 leading-tight">
            <div className="truncate text-[11.5px]">{p.username}</div>
            <div className="ltr truncate font-mono text-[8.5px] uppercase tracking-[0.14em] text-muted/70">{p.role}</div>
          </div>
          <span className={cx('h-1.5 w-1.5 shrink-0 rounded-full', p.online ? 'bg-ok' : 'bg-bad')} title={p.online ? 'online' : 'offline'} />
        </div>
      )}
      <div className={cx('flex gap-1', collapsed && 'flex-col items-center')}>
        <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} label={L('تم', 'Theme')} onClick={toggleTheme} className="h-7 w-7" />
        <button
          className={cx('rounded px-1.5 font-mono text-[10px] text-muted hover:bg-panel2 hover:text-fg', collapsed ? 'h-7' : 'h-8')}
          onClick={() => setLang(isFa ? 'en' : 'fa')}
          title={isFa ? 'English' : 'فارسی'}
        >
          {isFa ? 'EN' : 'FA'}
        </button>
        <IconButton icon="logout" label={L('خروج', 'Log out')} onClick={p.onLogout} className="h-7 w-7" />
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-bg">
      {/* desktop rail */}
      <aside
        className={cx(
          'sticky top-0 hidden h-screen shrink-0 flex-col border-e border-line/70 bg-side lg:flex',
          collapsed ? 'w-[58px]' : 'w-[232px]'
        )}
      >
        <div className={cx('flex items-center gap-2 border-b border-line/70 px-3', collapsed ? 'h-14 justify-center' : 'h-14 justify-between')}>
          <Logo version={p.version} collapsed={collapsed} dense />
          {!collapsed && <IconButton icon="chevron" label={L('جمع کردن', 'Collapse')} onClick={() => setCollapsed(true)} className="h-7 w-7" />}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{nav}</div>
        {foot}
      </aside>

      {/* mobile drawer */}
      {open && (
        <div className="fixed inset-0 z-50 lg:hidden" onClick={() => setOpen(false)}>
          <div className="absolute inset-0 bg-black/65" />
          <aside
            className="absolute inset-y-0 end-0 flex w-[268px] flex-col border-s border-line bg-side animate-fadeIn"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
          >
            <div className="flex h-14 items-center justify-between border-b border-line/70 px-3">
              <Logo version={p.version} dense />
              <IconButton icon="close" label={L('بستن', 'Close')} onClick={() => setOpen(false)} />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">{nav}</div>
            {foot}
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-12 items-center gap-2 border-b border-line/70 bg-bg px-3 lg:hidden">
          <IconButton icon="menu" label="menu" onClick={() => setOpen(true)} />
          <Logo version={p.version} dense />
          <span className={cx('ms-auto h-1.5 w-1.5 rounded-full', p.online ? 'bg-ok' : 'bg-bad')} title={p.online ? 'online' : 'offline'} />
        </header>
        {!p.online && (
          <div className="border-b border-bad/25 bg-bad/10 px-4 py-1.5 text-center text-[11px] text-bad">
            {L('ارتباط با سرور قطع است؛ اطلاعات قبلی نمایش داده می‌شود.', 'Connection lost — showing the last loaded data.')}
          </div>
        )}
        <main className="mx-auto w-full max-w-[1440px] flex-1 px-3 pb-24 pt-4 lg:px-6 lg:pb-8">{p.children}</main>
        <nav className="fixed inset-x-0 bottom-0 z-30 flex border-t border-line bg-side pb-[env(safe-area-inset-bottom)] lg:hidden">
          {MOBILE_NAV.filter((id) => items.some((n) => n.id === id)).map((id) => {
            const n = NAV.find((x) => x.id === id)!;
            const active = p.route === id;
            return (
              <button
                key={id}
                onClick={() => go(id)}
                aria-current={active ? 'page' : undefined}
                className={cx('flex flex-1 flex-col items-center justify-center gap-0.5 py-2 text-[9.5px] transition-colors', active ? 'text-accent' : 'text-muted')}
              >
                <Icon name={n.icon} className="h-[17px] w-[17px]" />
                {n.label.split(' ')[0]}
              </button>
            );
          })}
          <button onClick={() => setOpen(true)} className="flex flex-col items-center justify-center gap-0.5 py-2 text-[9.5px] text-muted">
            <Icon name="dots" className="h-[17px] w-[17px]" />
            {L('بیشتر', 'More')}
          </button>
        </nav>
      </div>
    </div>
  );
}
