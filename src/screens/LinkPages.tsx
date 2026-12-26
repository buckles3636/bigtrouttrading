import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../client';

function LinkPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="link-page">
      <section className="auth panel">
        <div className="eyebrow">BIG TROUT ACCOUNT</div>
        <h2>{title}</h2>
        {children}
      </section>
    </main>
  );
}

/** Opened from a mailed or handed-out link, or by a sign-in whose password is too short. */
export function ResetPassword({
  token,
  reason,
  onDone,
}: {
  token: string;
  reason?: string;
  onDone: (message: string) => void;
}) {
  const [account, setAccount] = useState<{ name: string; minLength: number } | null>(null);
  const [expired, setExpired] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setAccount(null);
    setExpired('');
    api('reset-check', { token }).then(setAccount, (e: Error) => setExpired(e.message));
  }, [token]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const { password, repeat } = Object.fromEntries(new FormData(e.currentTarget));
    if (password !== repeat) return setError('Both passwords must match');
    setBusy(true);
    setError('');
    try {
      await api('reset-password', { token, password });
      onDone('Password changed. Sign in with your new password.');
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  if (expired)
    return (
      <LinkPage title="That link is spent.">
        <p className="muted">{expired}</p>
        <button className="primary" onClick={() => onDone('')}>
          Back to sign in
        </button>
      </LinkPage>
    );
  if (!account)
    return (
      <LinkPage title="Get back in.">
        <p className="muted" role="status">
          Checking your link…
        </p>
      </LinkPage>
    );
  return (
    <LinkPage title="Get back in.">
      <p className="muted">
        {reason && <>{reason} </>}
        Choose a new password for <b>{account.name}</b>. Every device gets signed out.
      </p>
      <form onSubmit={submit}>
        {/* Lets password managers save the new password under the right name. */}
        <input hidden readOnly name="username" autoComplete="username" value={account.name} />
        <label>
          New password
          <input
            type="password"
            name="password"
            required
            autoFocus
            minLength={account.minLength}
            maxLength={128}
            autoComplete="new-password"
          />
          <small>At least {account.minLength} characters. No other password rules.</small>
        </label>
        <label>
          Repeat new password
          <input
            type="password"
            name="repeat"
            required
            maxLength={128}
            autoComplete="new-password"
          />
        </label>
        {error && (
          <p className="notice error form-notice" role="alert">
            {error}
          </p>
        )}
        <button className="primary" disabled={busy}>
          {busy ? 'One moment…' : 'Set new password'}
        </button>
      </form>
    </LinkPage>
  );
}

export function VerifyEmail({ token, onDone }: { token: string; onDone: () => void }) {
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  // The link works once, so it must not be sent twice.
  const sent = useRef('');
  useEffect(() => {
    if (sent.current === token) return;
    sent.current = token;
    api('verify-email', { token }).then(
      () =>
        setResult({
          ok: true,
          message: 'If you ever forget your password, we can mail you a link to get back in.',
        }),
      (e: Error) => setResult({ ok: false, message: e.message }),
    );
  }, [token]);
  return (
    <LinkPage
      title={!result ? 'One moment…' : result.ok ? 'Email confirmed.' : 'That did not work.'}
    >
      <p className="muted" role="status">
        {result?.message ?? 'Confirming your email address.'}
      </p>
      {result && (
        <button className="primary" onClick={onDone}>
          To the pond →
        </button>
      )}
    </LinkPage>
  );
}
