import { useState, type FormEvent } from 'react';
import { api, sandboxBuild } from '../client';
import { signInWindow } from '../schedule';
import { settings } from '../settings';
import type { Rules } from '../types';
import { RulesView } from './Rules';

type Mode = 'login' | 'register' | 'forgot';
export type AuthProps = {
  rules: Rules | null;
  loading: boolean;
  onSignedIn: () => Promise<void>;
  onError: (message: string) => void;
  /** Opens the page that sets a new password. */
  onReset: (token: string) => void;
};

const headings = {
  login: 'Dive back in.',
  register: 'Make your entrance.',
  forgot: 'Get back in.',
};
const intros = {
  login: 'Keep an eye on your portfolio and the competition.',
  register: 'Your real name. Your own password. Your shot at Big Trout.',
  forgot: 'We mail you a link to choose a new password.',
};
const submitLabels = {
  login: 'Enter the pond →',
  register: 'Create account & enter the pond →',
  forgot: 'Send me a link →',
};

/** Sign in, registration and asking for a reset link. */
export function AuthPanel({ rules, loading, onSignedIn, onError, onReset }: AuthProps) {
  const [mode, setMode] = useState<Mode>('login');
  const [busy, setBusy] = useState(false);
  const [read, setRead] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [sent, setSent] = useState('');
  const { stake, mail } = settings;

  function choose(next: Mode) {
    setMode(next);
    setSent('');
    onError('');
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    onError('');
    const fields = Object.fromEntries(new FormData(e.currentTarget));
    try {
      if (mode === 'forgot') {
        setSent((await api('forgot-password', fields)).message);
        return;
      }
      const result =
        mode === 'register'
          ? await api('register', {
              ...fields,
              acceptedRules: agreed,
              rulesVersion: rules?.version,
              confirmedFunding: fields.confirmedFunding === 'on',
              confirmedStake: stake,
            })
          : await api('login', fields);
      if (result.passwordUpgradeRequired) onReset(result.token);
      else await onSignedIn();
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="auth panel">
      <div className="eyebrow">WELCOME TO THE POND</div>
      <h2>{headings[mode]}</h2>
      <p className="muted">{intros[mode]}</p>
      <div className="segmented">
        <button className={mode === 'login' ? 'active' : ''} onClick={() => choose('login')}>
          Sign in
        </button>
        <button className={mode === 'register' ? 'active' : ''} onClick={() => choose('register')}>
          New participant
        </button>
      </div>
      {mode === 'forgot' && (sent || !mail) ? (
        <p className="notice form-notice" role="status">
          {sent || 'Mail is not set up here. Ask your competition admin for a reset link.'}
        </p>
      ) : (
        <form onSubmit={submit} key={mode}>
          {mode === 'forgot' ? (
            <label>
              Full name or email
              <input name="account" required maxLength={254} autoComplete="username" autoFocus />
            </label>
          ) : (
            <label>
              Full name
              <input
                name="name"
                required
                maxLength={50}
                autoComplete="username"
                placeholder="Full name"
              />
            </label>
          )}
          {mode === 'register' && (
            <label>
              New-user password
              <input type="password" name="registrationPassword" required autoComplete="off" />
            </label>
          )}
          {mode !== 'forgot' && (
            <label>
              {mode === 'register' ? 'Choose your personal password' : 'Personal password'}
              <input
                type="password"
                name="password"
                required
                minLength={mode === 'login' ? undefined : 6}
                maxLength={128}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              />
              {mode !== 'login' && <small>At least 6 characters. No other password rules.</small>}
            </label>
          )}
          {mode === 'register' && (
            <>
              <label>
                Confirm personal password
                <input
                  type="password"
                  name="confirmPassword"
                  required
                  maxLength={128}
                  autoComplete="new-password"
                />
              </label>
              {mail && (
                <label>
                  Email (optional)
                  <input type="email" name="email" maxLength={254} autoComplete="email" />
                  <small>
                    Only used if you forget your password. We send a link to confirm it.
                  </small>
                </label>
              )}
              <div className="rules-step">
                <b>Before you join: know the rules.</b>
                {rules ? (
                  <RulesView rules={rules} onRead={() => setRead(true)} />
                ) : (
                  <p>Loading the rules…</p>
                )}
              </div>
              <label className="check">
                <input
                  type="checkbox"
                  required
                  disabled={!read}
                  checked={agreed}
                  onChange={(e) => setAgreed(e.target.checked)}
                />
                <span>
                  I’ve read and agree to the competition rules.
                  {!read && <small>Read the rules above to continue.</small>}
                </span>
              </label>
              <label className="check">
                <input type="checkbox" name="confirmedFunding" required />
                <span>
                  {sandboxBuild
                    ? `I understand this account starts with $${stake} of simulated money.`
                    : `I have designated exactly $${stake} of my own money as competition capital.`}
                </span>
              </label>
            </>
          )}
          <button
            className="primary"
            disabled={busy || loading || (mode === 'register' && (!rules || !agreed))}
          >
            {busy ? 'One moment…' : submitLabels[mode]}
          </button>
        </form>
      )}
      {mode === 'login' && (
        <button className="quiet reset" onClick={() => choose('forgot')}>
          Forgot your password?
        </button>
      )}
      <p className="fine">
        {sandboxBuild ? 'Sandbox trading is open now · No real money or prizes' : signInWindow()}
      </p>
    </section>
  );
}
