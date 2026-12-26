import { randomBytes } from 'node:crypto';
import { config } from '../server/config.ts';
import { db } from '../server/db.ts';
import { hashToken } from '../server/auth.ts';
import { normalizeName } from '../server/names.ts';
const [action, name] = process.argv.slice(2);
if (!['promote', 'reset'].includes(action) || !name)
  throw new Error('Usage: tsx scripts/admin.ts promote|reset "Existing Name"');
const u = (await db.query('SELECT id FROM users WHERE name_key=$1', [normalizeName(name).key]))
  .rows[0];
if (!u) throw new Error('No account with that name');
if (action === 'promote') {
  await db.query("UPDATE users SET role='admin' WHERE id=$1", [u.id]);
  console.log('Administrator role assigned');
} else {
  await db.query('DELETE FROM sessions WHERE user_id=$1', [u.id]);
  const token = randomBytes(32).toString('hex');
  await db.query("INSERT INTO password_resets VALUES($1,$2,now()+interval '1 hour',NULL)", [
    hashToken(token),
    u.id,
  ]);
  console.log('Signed out everywhere. This link works once, for an hour:');
  console.log(`${config.siteUrl}#reset/${token}`);
}
await db.end();
