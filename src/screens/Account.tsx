import { useState, type FormEvent } from 'react';
import { Modal } from '../components/Modal';
import { api } from '../client';
import type { Me } from '../types';

/** Add, change or confirm the address used for password resets. */
export function AccountDialog({
  me,
  onChanged,
  onClose,
}: {
  me: Me;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);

  async function run(work: () => Promise<string>) {
    setBusy(true);
    setMessage(null);
    try {
      const text = await work();
      await onChanged();
      setMessage({ text });
    } catch (e) {
      setMessage({ text: (e as Error).message, error: true });
    } finally {
      setBusy(false);
    }
  }
  const checkMail = (email: string) =>
    `We sent a link to ${email}. Open it within 24 hours to confirm the address.`;

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const { email, password } = Object.fromEntries(new FormData(form)) as Record<string, string>;
    void run(async () => {
      const { sent } = await api('account/email', { email, password });
      form.reset();
      if (sent) return checkMail(email);
      return email ? 'That address is already confirmed.' : 'Your email address was removed.';
    });
  }
  const resend = () =>
    run(async () => {
      await api('account/email/check', {});
      return checkMail(me.email!);
    });

  return (
    <Modal labelledBy="account-title">
      <div className="section-title">
        <h2 id="account-title">Your account</h2>
        <button className="quiet" onClick={onClose} aria-label="Close account">
          ✕
        </button>
      </div>
      <div className="account-email">
        <div>
          <span>EMAIL</span>
          <b>{me.email ?? 'None yet'}</b>
        </div>
        {me.email && (
          <span className={`tag ${me.email_verified ? 'good' : 'warn'}`}>
            {me.email_verified ? 'Confirmed' : 'Not confirmed'}
          </span>
        )}
        {me.email && !me.email_verified && (
          <button className="secondary" disabled={busy} onClick={() => void resend()}>
            Send the link again
          </button>
        )}
      </div>
      <p className="muted">
        Only used to get you back in when you forget your password. Other players never see it.
      </p>
      <form onSubmit={submit}>
        <div className="form-grid">
          <label>
            {me.email ? 'New email' : 'Email'}
            <input type="email" name="email" maxLength={254} autoComplete="email" />
          </label>
          <label>
            Current password
            <input
              type="password"
              name="password"
              required
              maxLength={128}
              autoComplete="current-password"
            />
          </label>
        </div>
        {me.email && <small className="form-hint">Leave the email empty to remove it.</small>}
        {message && (
          <p
            className={`notice form-notice ${message.error ? 'error' : ''}`}
            role={message.error ? 'alert' : 'status'}
          >
            {message.text}
          </p>
        )}
        <button className="primary" disabled={busy}>
          {busy ? 'One moment…' : me.email ? 'Change email' : 'Add email'}
        </button>
      </form>
    </Modal>
  );
}

const REMINDER = 'trout-email-reminder';

/** One quiet line for players who could not reset a forgotten password themselves. */
export function EmailReminder({ me, onOpen }: { me: Me; onOpen: () => void }) {
  const [hidden, setHidden] = useState(() => localStorage.getItem(REMINDER) === me.id);
  if (hidden || me.email_verified) return null;
  return (
    <p className="reminder">
      {me.email
        ? 'Your email is not confirmed yet, so a forgotten password cannot be reset by mail.'
        : 'No email on your account, so a forgotten password cannot be reset by mail.'}
      <button className="quiet" onClick={onOpen}>
        {me.email ? 'Confirm it' : 'Add one'}
      </button>
      <button
        className="quiet"
        aria-label="Hide this reminder"
        onClick={() => {
          localStorage.setItem(REMINDER, me.id);
          setHidden(true);
        }}
      >
        ×
      </button>
    </p>
  );
}
