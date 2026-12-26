#!/usr/bin/env python3
"""Provision least-privilege application roles; run locally, never in the API."""

import argparse, os, secrets, subprocess, json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--sandbox", action="store_true")
parser.add_argument("--test", action="store_true")
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent
path = (
    Path("/tmp/bigtrout-hardening-test.env")
    if args.test
    else root / (".dev.env" if args.sandbox else ".env")
)
text = path.read_text()
env = dict(
    line.split("=", 1)
    for line in text.splitlines()
    if "=" in line and not line.lstrip().startswith("#")
)
for key in ("API_DB_PASSWORD", "WORKER_DB_PASSWORD", "RATE_LIMIT_SECRET"):
    if key not in env:
        env[key] = secrets.token_hex(32)
        text += "\n" + key + "=" + env[key]
# API receives only non-secret capability flags; the worker alone mounts the key.
try:
    alpaca = json.loads((root / ".secrets/alpaca.json").read_text()) if not args.test else {}
except (FileNotFoundError, ValueError):
    alpaca = {}
for key, value in {
    "ALPACA_CONFIGURED": "true" if alpaca.get("key") and alpaca.get("secret") else "false",
    "ALPACA_STOCK_FEED": alpaca.get("stockFeed", "iex"),
    "ALPACA_OPTION_FEED": alpaca.get("optionFeed", "indicative"),
}.items():
    if key not in env:
        env[key] = value
        text += "\n" + key + "=" + value
# Preserve the existing owner credential; only runtime role secrets are generated.
for key in ("API_DB_PASSWORD", "WORKER_DB_PASSWORD"):
    if not all(c in "0123456789abcdef" for c in env[key]):
        raise SystemExit("Runtime passwords must be generated hex values")
tmp = path.with_name(path.name + ".access.tmp")
tmp.write_text(text.rstrip() + "\n")
tmp.chmod(0o600)
tmp.replace(path)
project = "bigtrout-check" if args.test else "bigtrout-dev" if args.sandbox else "bigtrout"
owner = "bigtrout_dev" if args.sandbox else "bigtrout"
sql = f"""BEGIN;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='trout_api') THEN CREATE ROLE trout_api; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='trout_worker') THEN CREATE ROLE trout_worker; END IF;
END $$;
ALTER ROLE trout_api WITH LOGIN PASSWORD '{env["API_DB_PASSWORD"]}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 12;
ALTER ROLE trout_worker WITH LOGIN PASSWORD '{env["WORKER_DB_PASSWORD"]}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 12;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM trout_api,trout_worker;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM trout_api,trout_worker;
GRANT CONNECT ON DATABASE {owner} TO trout_api,trout_worker;
GRANT USAGE ON SCHEMA public TO trout_api,trout_worker;
GRANT SELECT ON users,rule_versions,rule_acceptances,sessions,events,snapshots,quotes,password_resets,manual_marks TO trout_api;
GRANT INSERT(id,name,name_key,password_hash,rules_version,rules_accepted_at) ON users TO trout_api;
GRANT UPDATE(password_hash,rules_version,rules_accepted_at) ON users TO trout_api;
GRANT INSERT ON rule_acceptances,sessions,events,snapshots,quotes,password_resets,manual_marks TO trout_api;
GRANT UPDATE(voided_at,void_reason) ON events TO trout_api;
GRANT UPDATE(used_at) ON password_resets TO trout_api;
GRANT DELETE ON sessions TO trout_api;
GRANT SELECT(id) ON users TO trout_worker;
GRANT SELECT ON events,quotes,snapshots TO trout_worker;
GRANT INSERT ON quotes,snapshots,events TO trout_worker;
GRANT SELECT(expires_at),DELETE ON sessions,password_resets TO trout_worker;
GRANT USAGE ON SEQUENCE snapshots_id_seq,quotes_id_seq TO trout_api,trout_worker;
COMMIT;
"""
p = subprocess.run(
    [
        "docker",
        "exec",
        "-i",
        project + "-db-1",
        "psql",
        "-X",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        owner,
        "-d",
        owner,
    ],
    input=sql,
    text=True,
    capture_output=True,
)
if p.returncode:
    raise SystemExit(
        "Role provisioning failed; no SQL/credential output printed. Review permissions locally."
    )
print(project + ": API and worker roles provisioned; private environment updated")
