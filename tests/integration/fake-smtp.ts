// A mail server that keeps what it receives. TLS from the first byte, like port 465.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:tls';

export type Received = { user: string; from: string; to: string; raw: string; text: string };
const ACCOUNT = 'trout@mail.test';
const PASSWORD = 'mail:p@ss/word';

const decodeQuotedPrintable = (body: string) =>
  Buffer.from(
    body
      .replace(/=\r\n/g, '')
      .replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))),
    'latin1',
  ).toString('utf8');

export async function fakeSmtp() {
  const folder = mkdtempSync(join(tmpdir(), 'fake-smtp-'));
  const key = join(folder, 'key.pem'),
    cert = join(folder, 'cert.pem');
  execFileSync(
    'openssl',
    `req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout ${key} -out ${cert}`.split(
      ' ',
    ),
    { stdio: 'ignore' },
  );
  const received: Received[] = [];
  const state = {
    /** Reply to RCPT TO; anything but 250 refuses the mail. */
    recipientReply: '250 OK',
    signIns: 0,
  };

  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) => {
    let buffer = '',
      user = '',
      from = '',
      to = '',
      inData = false;
    const say = (line: string) => socket.write(line + '\r\n');
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    say('220 fake ready');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf(inData ? '\r\n.\r\n' : '\r\n');
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (inData ? 5 : 2));
        if (inData) {
          inData = false;
          const body = line.slice(line.indexOf('\r\n\r\n') + 4);
          const text = /quoted-printable/i.test(line) ? decodeQuotedPrintable(body) : body;
          received.push({ user, from, to, raw: line, text: text.replaceAll('\r\n', '\n') });
          say('250 queued');
        } else if (/^EHLO/i.test(line)) socket.write('250-fake\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH PLAIN/i.test(line)) {
          state.signIns++;
          const [, name, password] = Buffer.from(line.slice(11), 'base64').toString().split('\0');
          user = name;
          say(name === ACCOUNT && password === PASSWORD ? '235 OK' : '535 5.7.8 Refused');
        } else if (/^MAIL FROM/i.test(line)) {
          from = /<(.*?)>/.exec(line)![1];
          say(from === ACCOUNT ? '250 OK' : '553 5.7.1 Sender must be the account address');
        } else if (/^RCPT TO/i.test(line)) {
          to = /<(.*?)>/.exec(line)![1];
          say(state.recipientReply.replace('%s', to));
        } else if (/^DATA/i.test(line)) {
          inData = true;
          say('354 Go ahead');
        } else if (/^QUIT/i.test(line)) {
          say('221 Bye');
          socket.end();
        } else say('250 OK');
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as { port: number };
  const url = (password: string) =>
    `smtps://${encodeURIComponent(ACCOUNT)}:${encodeURIComponent(password)}@localhost:${port}`;
  return {
    account: ACCOUNT,
    password: PASSWORD,
    received,
    state,
    /** Worker settings for this server. */
    env: {
      SMTP_URL: url(PASSWORD),
      MAIL_FROM: `Big Trout <${ACCOUNT}>`,
      NODE_EXTRA_CA_CERTS: cert,
    },
    refusedEnv: {
      SMTP_URL: url('wrong-mail-password'),
      MAIL_FROM: ACCOUNT,
      NODE_EXTRA_CA_CERTS: cert,
    },
    async stop() {
      await new Promise((done) => server.close(done));
      rmSync(folder, { recursive: true });
    },
  };
}
