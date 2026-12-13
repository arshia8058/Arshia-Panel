import { L, isFa } from '../lib/i18n';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, ReactNode, InputHTMLAttributes, SelectHTMLAttributes, TextareaHTMLAttributes } from 'react';
import { Icon } from './icons';
import { fa } from '../lib/format';

export function cx(...c: Array<string | false | null | undefined>) {
  return c.filter(Boolean).join(' ');
}

// ---------- Button ----------
type BtnVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export function Button({
  variant = 'secondary',
  size = 'md',
  loading,
  icon,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: 'sm' | 'md'; loading?: boolean; icon?: string }) {
  const v = {
    // the accent fill carries the primary action only; everything else stays quiet so one button leads the eye
    primary: 'border-transparent bg-accent font-semibold text-accent-fg hover:brightness-110 active:brightness-95',
    secondary: 'border-line bg-s2/70 text-fg hover:border-line-strong hover:bg-s2',
    ghost: 'border-transparent text-fg3 hover:bg-s2 hover:text-fg',
    danger: 'border-bad/35 bg-bad/[0.07] text-bad hover:bg-bad/15'
  }[variant];
  return (
    <button
      type="button"
      className={cx(
        'inline-flex select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-[7px] border font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45',
        size === 'sm' ? 'h-8 px-2.5 text-[12px]' : 'h-9 px-3.5 text-[13px]',
        v,
        className
      )}
      disabled={loading || rest.disabled}
      {...rest}
    >
      {loading ? <Spinner className="h-4 w-4" /> : icon ? <Icon name={icon} className="h-4 w-4" /> : null}
      {children}
    </button>
  );
}

export function IconButton({ icon, label, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; label: string }) {
  return (
    <button type="button" aria-label={label} title={label} className={cx('inline-flex h-9 w-9 items-center justify-center rounded-[7px] text-fg3 transition-colors hover:bg-s2 hover:text-fg disabled:opacity-40', className)} {...rest}>
      <Icon name={icon} className="h-4 w-4" />
    </button>
  );
}

export function Spinner({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <svg className={cx('animate-spin', className)} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity=".25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

// ---------- Card ----------
export function Card({ title, action, children, className, bodyClass }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; bodyClass?: string }) {
  return (
    <section className={cx('card min-w-0 animate-fadeIn', className)}>
      {(title || action) && (
        <div className="flex items-center justify-between gap-3 border-b border-line-soft px-4 py-3">
          <h2 className="min-w-0 truncate text-[13px] font-semibold text-fg">{title}</h2>
          {action}
        </div>
      )}
      <div className={cx('p-4', bodyClass)}>{children}</div>
    </section>
  );
}

export function StatCard({ label, value, hint, tone = 'default', icon }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'default' | 'ok' | 'bad' | 'warn' | 'accent'; icon?: string }) {
  const toneCls = { default: 'text-fg', ok: 'text-ok', bad: 'text-bad', warn: 'text-warn', accent: 'text-accent' }[tone];
  return (
    <div className={cx('card relative min-w-0 overflow-hidden px-4 py-3.5', tone !== 'default' && 'pl-4')}>
      <span className={cx('absolute inset-y-0 start-0 w-[2px]', tone === 'default' ? 'bg-line' : tone === 'accent' ? 'bg-accent' : tone === 'ok' ? 'bg-ok' : tone === 'bad' ? 'bg-bad' : 'bg-warn')} aria-hidden />
      <div className="flex items-center gap-1.5">
        {icon && <Icon name={icon} className="h-3.5 w-3.5 shrink-0 text-fg4" />}
        <span className="truncate text-[11px] font-medium uppercase tracking-[0.06em] text-fg4">{label}</span>
      </div>
      <div className={cx('figure-sm mt-2 truncate num', toneCls)}>{value}</div>
      {hint && <div className="mt-1.5 truncate text-[11.5px] text-fg3">{hint}</div>}
    </div>
  );
}

/** Extra content (e.g. sub-page tabs) a parent page injects under every PageHeader it renders. */
export const HeaderExtra = createContext<ReactNode>(null);

export function PageHeader({ eyebrow, title, desc, actions }: { eyebrow: string; title: string; desc?: string; actions?: ReactNode }) {
  const extra = useContext(HeaderExtra);
  return (
    <div className="mb-5 flex animate-fadeIn flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        <div className="eyebrow">{eyebrow}</div>
        <h1 className="page-title">{title}</h1>
        {desc && <p className="page-desc">{desc}</p>}
        {extra && <div className="mt-3">{extra}</div>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

// ---------- Badge ----------
export function Badge({ tone = 'default', children, className }: { tone?: 'default' | 'ok' | 'bad' | 'warn' | 'accent' | 'blue'; children: ReactNode; className?: string }) {
  const t = {
    default: 'bg-s2 text-fg3 border-line',
    ok: 'bg-ok/10 text-ok border-ok/25',
    bad: 'bg-bad/10 text-bad border-bad/25',
    warn: 'bg-warn/10 text-warn border-warn/25',
    accent: 'bg-accent/10 text-accent border-accent/25',
    blue: 'bg-accent2/10 text-accent2 border-accent2/25'
  }[tone];
  const dot = { default: 'bg-muted', ok: 'bg-ok', bad: 'bg-bad', warn: 'bg-warn', accent: 'bg-accent', blue: 'bg-accent2' }[tone];
  return (
    <span className={cx('inline-flex items-center gap-1.5 whitespace-nowrap rounded-[5px] border px-2 py-[2px] text-[11px] font-medium', t, className)}>
      <i className={cx('h-1.5 w-1.5 shrink-0 rounded-full', dot)} aria-hidden />
      {children}
    </span>
  );
}

export function StatusDot({ tone }: { tone: 'ok' | 'bad' | 'warn' | 'muted' }) {
  const c = { ok: 'bg-ok', bad: 'bg-bad', warn: 'bg-warn', muted: 'bg-muted' }[tone];
  return <span className={cx('inline-block h-1.5 w-1.5 shrink-0 rounded-full', c)} />;
}

// ---------- Form fields ----------
export function Field({ label, hint, error, children, className }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode; className?: string }) {
  return (
    <label className={cx('block', className)}>
      <span className="label">{label}</span>
      {children}
      {hint && !error && <span className="mt-1 block text-[11px] text-muted">{hint}</span>}
      {error && <span className="mt-1 block text-[11px] text-bad">{error}</span>}
    </label>
  );
}

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cx('input', className)} {...rest} />;
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cx('input min-h-[80px]', className)} {...rest} />;
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={cx('input', className)} {...rest}>
      {children}
    </select>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx('relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition disabled:opacity-50 after:absolute after:-inset-x-1.5 after:-inset-y-2 after:content-[""]', checked ? 'border-accent bg-accent' : 'border-line bg-panel2')}
    >
      <span className={cx('inline-block h-3.5 w-3.5 rounded-full bg-white transition', isFa ? (checked ? '-translate-x-[18px]' : '-translate-x-0.5') : checked ? 'translate-x-[18px]' : 'translate-x-0.5')} />
    </button>
  );
}

export function NumberInput({ value, onChange, min, max, step, className, placeholder }: { value: number | null | undefined; onChange: (v: number | null) => void; min?: number; max?: number; step?: number; className?: string; placeholder?: string }) {
  return (
    <input
      type="number"
      inputMode="decimal"
      className={cx('input ltr num text-left', className)}
      value={value ?? ''}
      min={min}
      max={max}
      step={step}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
    />
  );
}

// ---------- Modal ----------
/**
 * Height/offset of the *visual* viewport. On phones the soft keyboard shrinks the visual viewport
 * (iOS, and Android Chrome without interactive-widget=resizes-content) while 100vh/100dvh stay the
 * same, so a dialog sized with vh ends up with its fields and buttons hidden behind the keyboard.
 */
function useVisualViewport(active: boolean) {
  const [vv, setVv] = useState<{ h: number; top: number } | null>(null);
  useEffect(() => {
    if (!active) return;
    const v = window.visualViewport;
    const read = () => setVv(v ? { h: Math.round(v.height), top: Math.round(v.offsetTop) } : { h: window.innerHeight, top: 0 });
    read();
    v?.addEventListener('resize', read);
    v?.addEventListener('scroll', read);
    window.addEventListener('resize', read);
    return () => {
      v?.removeEventListener('resize', read);
      v?.removeEventListener('scroll', read);
      window.removeEventListener('resize', read);
    };
  }, [active]);
  return vv;
}

const isCoarsePointer = () => typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;

/**
 * Dialog. Root cause of the v1.3.1 "keyboard closes while typing" bug: the open-effect depended on
 * `onClose`, which callers pass as an inline arrow, so every parent re-render (e.g. the 15 s
 * polling of the Providers page) re-ran it and moved focus to the first focusable element (the
 * close button), which dismisses the phone keyboard. The effect now runs once per open, reads
 * onClose through a ref, never steals focus that is already inside the dialog, and on touch
 * devices focuses the dialog itself instead of a field (so the keyboard does not pop up uninvited).
 */
export function Modal({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const vv = useVisualViewport(open);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closeRef.current();
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const t = setTimeout(() => {
      const box = ref.current;
      if (!box || box.contains(document.activeElement)) return;
      const field = isCoarsePointer() ? null : box.querySelector<HTMLElement>('[data-dialog-body] input:not([type=hidden]),[data-dialog-body] select,[data-dialog-body] textarea');
      (field ?? box).focus({ preventScroll: true });
    }, 30);
    return () => {
      clearTimeout(t);
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [open]);

  // keep the focused field visible when the keyboard resizes the viewport
  useEffect(() => {
    if (!open || !vv) return;
    const el = document.activeElement as HTMLElement | null;
    if (el && bodyRef.current?.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
      const t = setTimeout(() => el.scrollIntoView?.({ block: 'nearest' }), 50);
      return () => clearTimeout(t);
    }
  }, [open, vv?.h]);

  if (!open) return null;
  const style = vv ? { top: vv.top, height: vv.h, bottom: 'auto' } : undefined;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center" style={style} role="dialog" aria-modal="true" aria-label={title}>
      <div className="absolute inset-0 bg-black/65 backdrop-blur-[1px]" onClick={() => closeRef.current()} />
      <div
        ref={ref}
        tabIndex={-1}
        className={cx('relative flex max-h-[calc(100%-1rem)] w-full animate-pop flex-col overscroll-contain rounded-t-[14px] border border-line-soft bg-s3 outline-none shadow-e2 sm:max-h-[90%] sm:rounded-[14px]', wide ? 'sm:max-w-3xl' : 'sm:max-w-lg')}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-line-soft px-4 py-3">
          <h3 className="text-[14px] font-semibold text-fg">{title}</h3>
          <IconButton icon="close" label={L('بستن', 'Close')} onClick={() => closeRef.current()} />
        </div>
        <div ref={bodyRef} data-dialog-body className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">{children}</div>
        {footer && <div data-dialog-footer className="flex shrink-0 flex-wrap justify-start gap-2 border-t border-line-soft bg-s3/95 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">{footer}</div>}
      </div>
    </div>
  );
}

// ---------- Confirm ----------
type ConfirmOpts = { title: string; message: ReactNode; confirmText?: string; danger?: boolean };
const ConfirmCtx = createContext<(o: ConfirmOpts) => Promise<boolean>>(async () => false);
export const useConfirm = () => useContext(ConfirmCtx);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<(ConfirmOpts & { resolve: (v: boolean) => void }) | null>(null);
  const confirm = useCallback((o: ConfirmOpts) => new Promise<boolean>((resolve) => setState({ ...o, resolve })), []);
  const close = (v: boolean) => {
    state?.resolve(v);
    setState(null);
  };
  return (
    <ConfirmCtx.Provider value={confirm}>
      {children}
      <Modal
        open={!!state}
        onClose={() => close(false)}
        title={state?.title ?? ''}
        footer={
          <>
            <Button variant={state?.danger ? 'danger' : 'primary'} onClick={() => close(true)}>
              {state?.confirmText ?? L('تأیید', 'Confirm')}
            </Button>
            <Button variant="ghost" onClick={() => close(false)}>
              {L('انصراف', 'Cancel')}
            </Button>
          </>
        }
      >
        <div className="text-sm leading-7 text-muted">{state?.message}</div>
      </Modal>
    </ConfirmCtx.Provider>
  );
}

// ---------- Toast ----------
type Toast = { id: number; text: string; tone: 'ok' | 'bad' | 'info' };
const ToastCtx = createContext<(text: string, tone?: Toast['tone']) => void>(() => undefined);
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const push = useCallback((text: string, tone: Toast['tone'] = 'ok') => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x.slice(-3), { id, text, tone }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), tone === 'bad' ? 6000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-20 z-[60] flex flex-col items-center gap-2 px-4 lg:bottom-6" aria-live="polite">
        {items.map((t) => (
          <div
            key={t.id}
            className={cx(
              'pointer-events-auto flex max-w-md animate-pop items-center gap-2 rounded border px-3 py-2 text-[12px]',
              t.tone === 'bad' ? 'border-bad/40 bg-panel text-bad' : t.tone === 'ok' ? 'border-ok/40 bg-panel text-fg' : 'border-line bg-panel text-fg'
            )}
          >
            <Icon name={t.tone === 'bad' ? 'alert' : 'check'} className="h-4 w-4 shrink-0" />
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ---------- Prompt (a real dialog instead of window.prompt) ----------
/**
 * One-field dialog for the small "ask for a value" actions (renew for N days, new path, new secret).
 * window.prompt is not styled, ignores RTL, blocks the page and cannot validate; this returns the
 * trimmed value or null when cancelled, and validates numbers before the caller sees them.
 */
type PromptOpts = {
  title: string;
  label?: string;
  hint?: ReactNode;
  value?: string;
  placeholder?: string;
  type?: 'text' | 'number';
  min?: number;
  max?: number;
  step?: number;
  confirmText?: string;
};
const PromptCtx = createContext<(o: PromptOpts) => Promise<string | null>>(async () => null);
export const usePrompt = () => useContext(PromptCtx);

export function PromptProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<(PromptOpts & { resolve: (v: string | null) => void }) | null>(null);
  const [val, setVal] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const prompt = useCallback((o: PromptOpts) => {
    setVal(o.value ?? '');
    setErr(null);
    return new Promise<string | null>((resolve) => setState({ ...o, resolve }));
  }, []);
  const close = (v: string | null) => {
    state?.resolve(v);
    setState(null);
  };
  const submit = () => {
    if (!state) return;
    const t = val.trim();
    if (state.type === 'number') {
      if (!/^-?\d+(\.\d+)?$/.test(t)) return setErr(L('یک عدد وارد کنید', 'Enter a number'));
      const n = Number(t);
      if (state.min !== undefined && n < state.min) return setErr(L(`کمتر از ${fa(state.min)} مجاز نیست`, `Must be at least ${state.min}`));
      if (state.max !== undefined && n > state.max) return setErr(L(`بیشتر از ${fa(state.max)} مجاز نیست`, `Must be at most ${state.max}`));
    }
    close(t);
  };
  return (
    <PromptCtx.Provider value={prompt}>
      {children}
      <Modal
        open={!!state}
        onClose={() => close(null)}
        title={state?.title ?? ''}
        footer={
          <>
            <Button variant="primary" onClick={submit}>
              {state?.confirmText ?? L('تأیید', 'Confirm')}
            </Button>
            <Button variant="ghost" onClick={() => close(null)}>
              {L('انصراف', 'Cancel')}
            </Button>
          </>
        }
      >
        <div onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), submit())}>
          <Field label={state?.label ?? ''} hint={state?.hint} error={err}>
            {state?.type === 'number' ? (
              <NumberInput
                value={val === '' ? null : Number(val)}
                onChange={(v) => {
                  setErr(null);
                  setVal(v === null ? '' : String(v));
                }}
                min={state?.min}
                max={state?.max}
                step={state?.step}
                placeholder={state?.placeholder}
              />
            ) : (
              <Input
                className="ltr"
                value={val}
                placeholder={state?.placeholder}
                onChange={(e) => {
                  setErr(null);
                  setVal(e.target.value);
                }}
              />
            )}
          </Field>
        </div>
      </Modal>
    </PromptCtx.Provider>
  );
}

// ---------- Misc ----------
export function EmptyState({ title, desc, action, icon = 'dots' }: { title: string; desc?: string; action?: ReactNode; icon?: string }) {
  return (
    <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
      <div className="mb-3.5 flex h-11 w-11 items-center justify-center rounded-full border border-line-soft bg-s2 text-fg4">
        <Icon name={icon} className="h-5 w-5" />
      </div>
      <div className="text-[13.5px] font-semibold text-fg">{title}</div>
      {desc && <p className="mt-1.5 max-w-sm text-[12px] leading-relaxed text-fg3">{desc}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export function ErrorBanner({ error, onRetry }: { error: string | null; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div className="mb-4 flex items-center justify-between gap-3 rounded-[8px] border border-bad/30 bg-bad/[0.08] px-3 py-2.5 text-[12px] text-bad">
      <span className="flex items-center gap-2">
        <Icon name="alert" className="h-3.5 w-3.5" />
        {error}
      </span>
      {onRetry && (
        <Button size="sm" variant="ghost" onClick={onRetry}>
          {L('تلاش دوباره', 'Retry')}
        </Button>
      )}
    </div>
  );
}

export function Loading() {
  return (
    <div className="flex items-center justify-center py-16 text-muted">
      <Spinner />
    </div>
  );
}

export function Pagination({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="flex items-center justify-between gap-2 border-t border-line-soft px-3 py-2.5 text-[11.5px] text-fg3">
      <span>
        {L(`${fa(total)} مورد · صفحهٔ ${fa(page)} از ${fa(pages)}`, `${fa(total)} items · page ${fa(page)} of ${fa(pages)}`)}
      </span>
      <div className="flex gap-1">
        <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          {L('قبلی', 'Previous')}
        </Button>
        <Button size="sm" variant="secondary" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          {L('بعدی', 'Next')}
        </Button>
      </div>
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: Array<{ value: T; label: string }> }) {
  return (
    <div className="flex max-w-full gap-1 overflow-x-auto border-b border-line-soft">
      {items.map((i) => (
        <button
          key={i.value}
          type="button"
          onClick={() => onChange(i.value)}
          aria-selected={value === i.value}
          role="tab"
          className={cx(
            '-mb-px min-h-[38px] whitespace-nowrap border-b-2 px-3.5 py-2 text-[12.5px] font-medium transition-colors',
            value === i.value ? 'border-accent text-fg' : 'border-transparent text-fg3 hover:border-line-strong hover:text-fg'
          )}
        >
          {i.label}
        </button>
      ))}
    </div>
  );
}

export function SearchInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <div className="relative min-w-0 flex-1 basis-full sm:max-w-xs sm:basis-auto">
      <Icon name="search" className="pointer-events-none absolute end-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg4" />
      <input className="input pe-9" type="search" value={value} placeholder={placeholder ?? 'جست‌وجو…'} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/** Country of a server from the panel's runtime GeoIP lookup: a bundled SVG flag (emoji flags do not render on
 *  Windows), or an honest "unknown" / "looking up" marker. */
export function Flag({ c, withName = false }: { c?: { code: string | null; name?: string | null; state?: string } | null; withName?: boolean }) {
  const code = c?.code && /^[a-z]{2}$/.test(c.code) ? c.code : null;
  const label = code ? c?.name || code.toUpperCase() : c?.state === 'pending' ? L('در حال تشخیص کشور', 'locating…') : L('کشور نامشخص', 'country unknown');
  return (
    <span className="inline-flex items-center gap-1.5 align-middle" title={label}>
      {code ? (
        <img src={`flags/${code}.svg`} alt={code.toUpperCase()} width={20} height={15} className="h-[15px] w-5 shrink-0 rounded-[3px] object-cover ring-1 ring-line/60" loading="lazy" />
      ) : (
        <span aria-label={label} className="inline-flex h-[15px] w-5 shrink-0 items-center justify-center rounded-[3px] border border-dashed border-line text-[10px] text-fg4">?</span>
      )}
      {withName && <span className="text-xs text-muted">{label}</span>}
    </span>
  );
}
