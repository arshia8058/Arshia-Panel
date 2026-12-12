import { useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, post } from '../lib/api';
import { Button, Field, Input } from '../components/ui';
import { useTheme } from '../components/Layout';
import { L, isFa, setLang } from '../lib/i18n';

export function LoginPage({ setup, instanceName, onDone }: { setup: boolean; instanceName: string; onDone: () => void }) {
  useTheme();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [token, setToken] = useState('');
  const [totp, setTotp] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (setup && password !== password2) return setError(L('تکرار رمز عبور یکسان نیست', 'Passwords do not match'));
    setBusy(true);
    try {
      if (setup) await post('/api/auth/setup', { username, password, setupToken: token });
      else await post('/api/auth/login', { username, password, ...(needTotp ? { totp } : {}) });
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'totp_required') setNeedTotp(true);
      else setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm animate-pop">
        <div className="mb-6 flex flex-col items-center text-center">
          <img src="favicon.svg" alt="" className="mb-3 h-16 w-16 rounded-2xl shadow-xl shadow-accent/20" />
          <div className="ltr text-lg font-bold">{instanceName}</div>
          <div className="ltr text-xs text-muted">One Panel. Multiple Protocols. Real Connectivity.</div>
        </div>
        <form onSubmit={submit} className="card space-y-4 p-5">
          <div className="flex items-start justify-between">
            <div>
              <h1 className="font-semibold">{setup ? L('راه‌اندازی اولیه', 'First-run setup') : L('ورود به پنل', 'Sign in')}</h1>
              <p className="mt-1 text-xs leading-6 text-muted">
                {setup
                  ? L('حساب مالک را بسازید. توکن راه‌اندازی در کنسول و فایل data/setup-token.txt است.', 'Create the owner account. The setup token is printed in the console and saved to data/setup-token.txt.')
                  : L('نام کاربری و رمز عبور مدیر را وارد کنید.', 'Enter your admin username and password.')}
              </p>
            </div>
            <button type="button" className="text-xs text-muted hover:text-fg" onClick={() => setLang(isFa ? 'en' : 'fa')}>
              {isFa ? 'EN' : 'فا'}
            </button>
          </div>
          {setup && (
            <Field label={L('توکن راه‌اندازی', 'Setup token')}>
              <Input className="ltr" value={token} onChange={(e) => setToken(e.target.value)} required autoComplete="off" />
            </Field>
          )}
          <Field label={L('نام کاربری', 'Username')}>
            <Input className="ltr" value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="username" autoFocus />
          </Field>
          <Field label={L('رمز عبور', 'Password')} hint={setup ? L('حداقل ۱۰ نویسه، دو نوع نویسه', 'min 10 chars, two character classes') : undefined}>
            <Input className="ltr" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete={setup ? 'new-password' : 'current-password'} />
          </Field>
          {setup && (
            <Field label={L('تکرار رمز عبور', 'Repeat password')}>
              <Input className="ltr" type="password" value={password2} onChange={(e) => setPassword2(e.target.value)} required autoComplete="new-password" />
            </Field>
          )}
          {needTotp && (
            <Field label={L('کد تأیید دومرحله‌ای', '2FA code')}>
              <Input className="ltr" inputMode="numeric" value={totp} onChange={(e) => setTotp(e.target.value)} required autoFocus autoComplete="one-time-code" />
            </Field>
          )}
          {error && <div className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-xs text-bad">{error}</div>}
          <Button type="submit" variant="primary" className="w-full" loading={busy}>
            {setup ? L('ساخت حساب و ورود', 'Create & sign in') : L('ورود', 'Sign in')}
          </Button>
        </form>
      </div>
    </div>
  );
}
