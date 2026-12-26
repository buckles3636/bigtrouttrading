import { when } from '../../format';
import { useAdmin } from './data';
import { Listing } from './Listing';

type MailStatus = {
  configured: boolean;
  stopped: boolean;
  queued: number;
  lastSuccess: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
};

export function Mail() {
  const list = useAdmin<MailStatus>('mail');
  const mail = list.data;
  const stopped = mail?.configured && mail.stopped;
  return (
    <section className="panel">
      <div className="section-title">
        <h2>Mail</h2>
        <button className="secondary" disabled={list.busy} onClick={() => void list.reload()}>
          Refresh
        </button>
      </div>
      <Listing list={list}>
        {mail && (
          <>
            {!mail.configured && (
              <p className="notice form-notice">
                Mail is off. Hand out reset links under Players, or set SMTP_URL and MAIL_FROM.
              </p>
            )}
            {stopped && (
              <p className="notice error form-notice" role="alert">
                The mail server refused the sign-in, so nothing is sent. Correct SMTP_URL, then
                restart the worker. After repeated refusals it waits an hour before trying again.
              </p>
            )}
            <dl className="mail-facts">
              <div>
                <dt>STATUS</dt>
                <dd className={stopped ? 'negative' : mail.configured ? 'positive' : 'muted'}>
                  {stopped ? 'Stopped' : mail.configured ? 'On' : 'Off'}
                </dd>
              </div>
              <div>
                <dt>WAITING TO BE SENT</dt>
                <dd>{mail.queued}</dd>
              </div>
              <div>
                <dt>LAST SENT</dt>
                <dd>{mail.lastSuccess ? when(mail.lastSuccess) : 'Never'}</dd>
              </div>
              <div>
                <dt>LAST PROBLEM</dt>
                <dd>
                  {mail.lastError ?? 'None'}
                  {mail.lastErrorAt && <small>{when(mail.lastErrorAt)}</small>}
                </dd>
              </div>
            </dl>
          </>
        )}
      </Listing>
    </section>
  );
}
