import { useState, type FormEvent } from 'react';
import { api, sandboxBuild } from '../client';
import { signInWindow } from '../schedule';
import { settings } from '../settings';
import type { Rules } from '../types';
import { RulesView } from './Rules';

type Mode = 'login' | 'register' | 'reset';
export type AuthProps = {
  rules: Rules | null;
  loading: boolean;
  onSignedIn: () => Promise<void>;
  onError: (message: string) => void;
  onSuccess: (message: string) => void;
};

const headings = { login: 'Dive back in.', register: 'Make your entrance.', reset: 'Get back in.' };
const submitLabels = {
  login: 'Enter the pond →',
  register: 'Create account & enter the pond →',
  reset: 'Set new password',
};

/** Sign in, registration and password reset. */
export function AuthPanel({ rules, loading, onSignedIn, onError, onSuccess }: AuthProps) {
  const [mode, setMode] = useState<Mode>('login');
  const [busy, setBusy] = useState(false);
  const [read, setRead] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [upgradeToken, setUpgradeToken] = useState('');
  const { stake } = settings;

  function choose(next: Mode) {
    setMode(next);
    onError('');
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    onError('');
    const fields = Object.fromEntries(new FormData(e.currentTarget));
    try {
      if (mode === 'reset') {
        await api('reset-password', { token: fields.token, password: fields.password });
        onSuccess('Password updated. Sign in with your personal password.');
        setUpgradeToken('');
        setMode('login');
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
      if (result.passwordUpgradeRequired) {
        setUpgradeToken(result.token);
        setMode('reset');
        onSuccess('Choose a personal password with at least 6 characters to continue.');
      } else await onSignedIn();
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
      <p className="muted">
        {mode === 'register'
          ? 'Your real name. Your own password. Your shot at Big Trout.'
          : 'Keep an eye on your portfolio and the competition.'}
      </p>
      <div className="segmented">
        <button className={mode === 'login' ? 'active' : ''} onClick={() => choose('login')}>
          Sign in
        </button>
        <button className={mode === 'register' ? 'active' : ''} onClick={() => choose('register')}>
          New participant
        </button>
      </div>
      <form onSubmit={submit} key={mode}>
        {mode !== 'reset' && (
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
        {mode === 'reset' && (
          <label>
            Reset code
            <input
              name="token"
              defaultValue={upgradeToken}
              key={upgradeToken}
              required
              autoComplete="off"
            />
          </label>
        )}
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
      <button className="quiet reset" onClick={() => setMode('reset')}>
        Have an administrator’s password-reset code?
      </button>
      <p className="fine">
        {sandboxBuild ? 'Sandbox trading is open now · No real money or prizes' : signInWindow()}
      </p>
    </section>
  );
}
