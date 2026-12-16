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
  { id: 'nodes', label: L('نودها', 'Nodes'), icon: 'server', group: 'net', perm: 'servers.manage' },
  { id: 'cdn', label: L('مدیریت CDN', 'CDN Management'), icon: 'globe', group: 'net', perm: 'servers.manage' },
  { id: 'ip-intel', label: L('IP Intelligence', 'IP Intelligence'), icon: 'shield', group: 'net', perm: 'servers.manage' },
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
          <div className="ltr truncate text-[14px] font-semibold tracking-tight text-fg">Arshia-Panel</div>
          <div className="ltr truncate text-[10.5px] font-medium uppercase tracking-[0.1em] text-fg4">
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
        <div key={g.id} className="pt-5 first:pt-1">
          <div className={cx('mb-1.5 flex items-center gap-2 px-2.5', collapsed && 'justify-center px-0')}>
            {!collapsed && <span className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-fg4">{g.label}</span>}
            {!collapsed && <span className="h-px flex-1 bg-line-soft" aria-hidden />}
            {collapsed && <span className="h-px w-5 bg-line-soft" aria-hidden />}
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
                    'group relative flex items-center gap-2.5 rounded-lg text-[13px] transition-colors duration-150',
                    collapsed ? 'mx-auto h-9 w-9 justify-center' : 'h-9 px-2.5',
                    active ? 'bg-s2 font-medium text-fg' : 'text-fg2 hover:bg-s2/60 hover:text-fg'
                  )}
                >
                  {active && <span className="absolute inset-y-2 start-0 w-[2px] rounded-full bg-accent" aria-hidden />}
                  <Icon name={n.icon} className={cx('h-4 w-4 shrink-0', active ? 'text-accent' : 'text-fg4 group-hover:text-fg3')} />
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
    <div className="border-t border-line-soft p-2.5">
      {!collapsed && (
        <div className="mb-2.5 flex items-center gap-2.5 rounded-lg bg-s2/60 px-2 py-1.5">
          <span className="relative grid h-7 w-7 shrink-0 place-items-center rounded-full bg-s3 text-[12px] font-semibold text-fg ring-1 ring-line">
            {p.username.slice(0, 1).toUpperCase()}
            <span className={cx('absolute -bottom-0.5 -end-0.5 h-2 w-2 rounded-full ring-2 ring-side', p.online ? 'bg-ok' : 'bg-bad')} />
          </span>
          <div className="min-w-0 flex-1 leading-tight">
            <div className="truncate text-[12.5px] font-medium text-fg">{p.username}</div>
            <div className="ltr truncate text-[10px] uppercase tracking-[0.1em] text-fg4">{p.role}</div>
          </div>
        </div>
      )}
      <div className={cx('flex gap-1', collapsed && 'flex-col items-center')}>
        <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} label={L('تم', 'Theme')} onClick={toggleTheme} className="h-8 w-8" />
        <button
          className={cx('rounded-lg px-2 text-[11px] font-semibold text-fg3 transition-colors hover:bg-s2 hover:text-fg', collapsed ? 'h-8' : 'h-8 flex-1')}
          onClick={() => setLang(isFa ? 'en' : 'fa')}
          title={isFa ? 'English' : 'فارسی'}
        >
          {isFa ? 'EN' : 'FA'}
        </button>
        <IconButton icon="logout" label={L('خروج', 'Log out')} onClick={p.onLogout} className="h-8 w-8" />
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-bg">
      {/* desktop rail — a floating rounded panel, not a full-height slab */}
      <aside className={cx('sticky top-0 hidden h-screen shrink-0 flex-col py-3 ps-3 lg:flex', collapsed ? 'w-[76px]' : 'w-[260px]')}>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-line-soft bg-side shadow-e1">
          <div className={cx('flex items-center gap-2 px-3', collapsed ? 'h-16 justify-center' : 'h-16 justify-between')}>
            <Logo version={p.version} collapsed={collapsed} dense />
            {!collapsed && <IconButton icon="chevron" label={L('جمع کردن', 'Collapse')} onClick={() => setCollapsed(true)} className="h-7 w-7" />}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">{nav}</div>
          {foot}
        </div>
      </aside>

      {/* mobile drawer — the same floating panel, sliding in from the end edge */}
      {open && (
        <div className="fixed inset-0 z-50 lg:hidden" onClick={() => setOpen(false)}>
          <div className="absolute inset-0 bg-black/70 backdrop-blur-[2px]" />
          <aside
            className="absolute inset-y-3 end-3 flex w-[282px] flex-col overflow-hidden rounded-2xl border border-line-soft bg-side shadow-e2 animate-fadeIn"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
          >
            <div className="flex h-16 items-center justify-between px-3">
              <Logo version={p.version} dense />
              <IconButton icon="close" label={L('بستن', 'Close')} onClick={() => setOpen(false)} />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">{nav}</div>
            {foot}
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="glass sticky top-0 z-30 flex h-14 items-center gap-2 border-b border-line-soft px-3 lg:hidden">
          <IconButton icon="menu" label="menu" onClick={() => setOpen(true)} />
          <Logo version={p.version} dense />
          <span className={cx('ms-auto inline-flex items-center gap-1.5 rounded-full border px-2 py-1 text-[10.5px] font-medium', p.online ? 'border-ok/30 bg-ok/10 text-ok' : 'border-bad/30 bg-bad/10 text-bad')}>
            <span className={cx('h-1.5 w-1.5 rounded-full', p.online ? 'bg-ok' : 'bg-bad')} />
            {p.online ? L('آنلاین', 'Online') : L('قطع', 'Offline')}
          </span>
        </header>
        {!p.online && (
          <div className="border-b border-bad/25 bg-bad/10 px-4 py-1.5 text-center text-[11px] text-bad">
            {L('ارتباط با سرور قطع است؛ اطلاعات قبلی نمایش داده می‌شود.', 'Connection lost — showing the last loaded data.')}
          </div>
        )}
        <main className="mx-auto w-full max-w-[1440px] flex-1 px-3 pb-28 pt-4 sm:px-4 lg:px-6 lg:pb-10 lg:pt-5">{p.children}</main>
        <nav className="glass fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-30 flex overflow-hidden rounded-2xl border border-line-soft shadow-e2 lg:hidden">
          {MOBILE_NAV.filter((id) => items.some((n) => n.id === id)).map((id) => {
            const n = NAV.find((x) => x.id === id)!;
            const active = p.route === id;
            return (
              <button
                key={id}
                onClick={() => go(id)}
                aria-current={active ? 'page' : undefined}
                className={cx('flex min-h-[52px] flex-1 flex-col items-center justify-center gap-1 text-[10.5px] font-medium transition-colors', active ? 'text-accent' : 'text-fg3')}
              >
                <Icon name={n.icon} className={cx('h-[19px] w-[19px]', active && 'text-accent')} />
                {n.label.split(' ')[0]}
              </button>
            );
          })}
          <button onClick={() => setOpen(true)} className="flex min-h-[52px] flex-1 flex-col items-center justify-center gap-1 text-[10.5px] font-medium text-fg3">
            <Icon name="dots" className="h-[19px] w-[19px]" />
            {L('بیشتر', 'More')}
          </button>
        </nav>
      </div>
    </div>
  );
}
