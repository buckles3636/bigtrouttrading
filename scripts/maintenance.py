#!/usr/bin/env python3
"""Run explicit owner-only migrations/admin commands without giving the API DDL rights."""

import argparse, os, subprocess
from pathlib import Path

p = argparse.ArgumentParser()
p.add_argument("--sandbox", action="store_true")
p.add_argument("action", choices=["migrate", "admin"])
p.add_argument("arguments", nargs="*")
a = p.parse_args()
root = Path(__file__).resolve().parent.parent
private = dict(
    line.split("=", 1)
    for line in (root / (".dev.env" if a.sandbox else ".env")).read_text().splitlines()
    if "=" in line and not line.lstrip().startswith("#")
)
owner = "bigtrout_dev" if a.sandbox else "bigtrout"
project = "bigtrout-dev" if a.sandbox else "bigtrout"
from urllib.parse import quote

password = private["DEV_DB_PASSWORD" if a.sandbox else "DB_PASSWORD"]
competition = {
    k: v
    for k, v in private.items()
    if k
    in (
        "COMPETITION_START",
        "COMPETITION_END",
        "TIMEZONE",
        "STAKE",
        "REBUY_BELOW",
        "RULES_FILE",
        "ACCEPTED_RULES_VERSIONS",
    )
}
env = {
    **os.environ,
    **competition,
    "DATABASE_URL": f"postgres://{owner}:{quote(password, safe='')}@db:5432/{owner}",
    "APP_ENV": "sandbox" if a.sandbox else "production",
}
cmd = [
    "docker",
    "run",
    "--rm",
    "--init",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=384m",
    "--pids-limit=64",
    "--network",
    project + "_default",
    "--env",
    "DATABASE_URL",
    "--env",
    "APP_ENV",
    *[x for k in competition for x in ("--env", k)],
    "bigtrout-runtime:hardened",
    "node",
    "scripts/" + a.action + ".ts",
    *a.arguments,
]
raise SystemExit(subprocess.run(cmd, env=env).returncode)
