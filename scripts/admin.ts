import { randomBytes, randomUUID } from 'node:crypto';
import { hashToken } from '../server/auth.ts';
import { config } from '../server/config.ts';
import { db } from '../server/db.ts';
import { normalizeName } from '../server/names.ts';

const [action, name, option] = process.argv.slice(2);

async function link(userId: string, hours: number) {
  const token = randomBytes(32).toString('hex');
  await db.query("INSERT INTO password_resets VALUES($1,$2,now()+$3*interval '1 hour',NULL)", [
    hashToken(token),
    userId,
    hours,
  ]);
  return `${config.siteUrl}#reset/${token}`;
}

async function main() {
  if (!['create', 'promote', 'reset'].includes(action) || !name)
    throw new Error('Usage: npm run admin create|promote|reset "Name" (create: --if-none)');
  const { name: shown, key } = normalizeName(name);
  const user = (await db.query('SELECT id FROM users WHERE name_key=$1', [key])).rows[0];
  if (action === 'create') {
    // For setup.sh, which runs again on every update.
    if (
      option === '--if-none' &&
      (await db.query("SELECT 1 FROM users WHERE role='admin'")).rowCount
    )
      return;
    if (user) throw new Error('That name is taken. Use promote for an existing account.');
    const id = randomUUID();
    await db.query("INSERT INTO users(id,name,name_key,role) VALUES($1,$2,$3,'admin')", [
      id,
      shown,
      key,
    ]);
    console.log(`Admin account "${shown}". Choose its password within 24 hours:`);
    console.log(await link(id, 24));
    return;
  }
  if (!user) throw new Error('No account with that name');
  if (action === 'promote') {
    await db.query("UPDATE users SET role='admin' WHERE id=$1", [user.id]);
    console.log('Administrator role assigned. A password under 12 characters must be replaced.');
  } else {
    await db.query('DELETE FROM sessions WHERE user_id=$1', [user.id]);
    console.log('Signed out everywhere. This link works once, for an hour:');
    console.log(await link(user.id, 1));
  }
}

await main()
  .catch((error) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  })
  .finally(() => db.end());
