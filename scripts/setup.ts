// Run by the one-shot `setup` service with the database owner: migrate, then
// (re)create the two least-privilege application roles. Safe to run again.
import { db, migrate } from '../server/db.ts';
import { ruleArchive } from '../server/rules.ts';

const roles = {
  trout_api: process.env.API_DB_PASSWORD,
  trout_worker: process.env.WORKER_DB_PASSWORD,
};

const grants = `
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM trout_api,trout_worker;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM trout_api,trout_worker;
GRANT USAGE ON SCHEMA public TO trout_api,trout_worker;
GRANT SELECT ON users,rule_versions,rule_acceptances,sessions,events,snapshots,quotes,password_resets,manual_marks,email_checks,mail_log,mail_status,admin_actions TO trout_api;
GRANT INSERT(id,name,name_key,password_hash,rules_version,rules_accepted_at,email) ON users TO trout_api;
GRANT UPDATE(password_hash,rules_version,rules_accepted_at,email,email_verified_at) ON users TO trout_api;
GRANT INSERT ON rule_acceptances,sessions,events,snapshots,quotes,password_resets,manual_marks,email_checks,mail_outbox,mail_log,admin_actions,snapshot_rebuilds TO trout_api;
GRANT UPDATE(voided_at,void_reason,voided_by) ON events TO trout_api;
GRANT UPDATE(used_at) ON password_resets,email_checks TO trout_api;
GRANT SELECT(id,user_id,kind),DELETE ON mail_outbox TO trout_api;
GRANT DELETE ON sessions TO trout_api;
GRANT SELECT(id) ON users TO trout_worker;
GRANT SELECT ON events,quotes,snapshots TO trout_worker;
GRANT INSERT ON quotes,snapshots,events TO trout_worker;
GRANT UPDATE(equity,profit,stale) ON snapshots TO trout_worker;
GRANT SELECT(id,user_id) ON snapshot_rebuilds TO trout_api;
GRANT SELECT,DELETE ON snapshot_rebuilds TO trout_worker;
GRANT SELECT(expires_at),DELETE ON sessions,password_resets,email_checks TO trout_worker;
GRANT SELECT(at),DELETE ON mail_log TO trout_worker;
GRANT SELECT,UPDATE(attempts,next_attempt_at),DELETE ON mail_outbox TO trout_worker;
GRANT SELECT,UPDATE(stopped,last_success_at,last_error,last_error_at,auth_failures,auth_failed_at) ON mail_status TO trout_worker;
GRANT SELECT,INSERT,UPDATE ON screenshot_usage TO trout_api;
GRANT SELECT(day),DELETE ON screenshot_usage TO trout_worker;
GRANT USAGE ON SEQUENCE snapshots_id_seq,quotes_id_seq TO trout_api,trout_worker;
GRANT USAGE ON SEQUENCE mail_log_id_seq,admin_actions_id_seq,snapshot_rebuilds_id_seq TO trout_api;
`;

try {
  if (Object.values(roles).some((password) => !password))
    throw new Error('API_DB_PASSWORD and WORKER_DB_PASSWORD are required');
  await migrate();
  for (const rules of ruleArchive)
    await db.query(
      'INSERT INTO rule_versions(version,content) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [rules.version, rules.content],
    );
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const database = client.escapeIdentifier(
      (await client.query('SELECT current_database() AS name')).rows[0].name,
    );
    for (const [role, password] of Object.entries(roles)) {
      if (!(await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount)
        await client.query(`CREATE ROLE ${role}`);
      await client.query(
        `ALTER ROLE ${role} WITH LOGIN PASSWORD ${client.escapeLiteral(password!)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 12`,
      );
    }
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO trout_api,trout_worker;${grants}`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  console.log('Database ready');
} catch (error) {
  console.error('Database setup failed:', (error as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
