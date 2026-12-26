import { db, migrate } from '../server/db.ts';
import { ruleArchive } from '../server/rules.ts';
try {
  await migrate();
  for (const r of ruleArchive)
    await db.query(
      'INSERT INTO rule_versions(version,content) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [r.version, r.content],
    );
  console.log('Database migration complete');
} finally {
  await db.end();
}
