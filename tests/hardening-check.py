#!/usr/bin/env python3
"""Integration regression against the disposable bigtrout-check stack ONLY."""

import http.cookiejar, json, subprocess, urllib.request, urllib.error, uuid, time

BASE = "http://localhost:18101"


def sql(statement, success=True):
    p = subprocess.run(
        [
            "docker",
            "exec",
            "-i",
            "bigtrout-check-db-1",
            "psql",
            "-X",
            "-v",
            "ON_ERROR_STOP=1",
            "-U",
            "bigtrout",
            "-d",
            "bigtrout",
            "-At",
        ],
        input=statement,
        text=True,
        capture_output=True,
    )
    assert (p.returncode == 0) == success, (statement, p.stderr)
    return p.stdout.strip()


class Client:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def call(self, path, body=None, headers=None):
        req = urllib.request.Request(
            BASE + "/api/" + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Origin": BASE, "Content-Type": "application/json", **(headers or {})},
        )
        try:
            with self.opener.open(req, timeout=20) as r:
                return r.status, json.load(r), dict(r.headers)
        except urllib.error.HTTPError as e:
            raw = e.read()
            return e.code, json.loads(raw) if raw else None, dict(e.headers)


a, b = Client(), Client()
for _ in range(30):
    try:
        if a.call("health")[0] == 200:
            break
    except OSError:
        time.sleep(0.5)
else:
    raise AssertionError("Test API not ready")
assert a.call("pond")[0] == 200 and a.call("pond")[1]["me"] is None
rules = a.call("rules")[1]
body = {
    "name": "Odessa",
    "registrationPassword": "aaaaaa",
    "password": "aaaaaa",
    "confirmPassword": "aaaaaa",
    "acceptedRules": True,
    "rulesVersion": rules["version"],
    "confirmedFunding": True,
}
assert a.call("register", {**body, "password": "12345", "confirmPassword": "12345"})[0] == 400
assert a.call("register", body, {"Origin": "https://evil.invalid"})[0] == 403
# A confirmation given for a different amount than the configured stake records nothing.
assert a.call("register", {**body, "confirmedStake": "500"})[0] == 400
assert a.call("register", body)[0] == 200
assert b.call("register", {**body, "name": "Marlow"})[0] == 200
me = a.call("pond")[1]["me"]["id"]
sql(
    f"UPDATE users SET rules_version='deffd4c227c043e3a82ca58a31a225ebca49f5ec0e594461bce02fcb03a18c3c' WHERE id='{me}'"
)
assert a.call("pond")[1]["needsRulesAcceptance"] is False
assert (
    a.call("marks?x=1", {})[0] == 403
)  # Past the consent gate; refused only for not being an administrator.
sql(f"UPDATE users SET rules_version='outdated' WHERE id='{me}'")
entry = {
    "requestId": str(uuid.uuid4()),
    "data": {"type": "fee", "amount": "1", "note": "Disposable test"},
}
for route in ["events?x=1", "%65vents?x=1", "marks?x=1", "void-trade?x=1"]:
    assert a.call(route, entry)[0] == 409, route
assert a.call("accept-rules", {"acceptedRules": True, "rulesVersion": rules["version"]})[0] == 200
assert a.call("events", entry)[0] == 200
assert a.call("events", entry)[0] == 200
assert a.call("events", {**entry, "data": {**entry["data"], "amount": "2"}})[0] == 409
assert next(p for p in a.call("pond")[1]["portfolios"] if p["id"] == me)["equity"] == "99"
for statement in [
    "CREATE TABLE forbidden(id int)",
    "UPDATE users SET role='admin'",
    "DELETE FROM events",
    "ALTER TABLE events ADD COLUMN broken text",
]:
    sql("SET ROLE trout_api;" + statement, success=False)
sql("SET ROLE trout_worker;SELECT password_hash FROM users", success=False)
sql("SET ROLE trout_worker;UPDATE events SET voided_at=now()", success=False)
assert (
    sql(
        "SELECT count(*) FROM pg_roles WHERE rolname IN ('trout_api','trout_worker') AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)"
    )
    == "0"
)
# Chart output is bounded but includes extrema, gaps and endpoints. A bucket is stale only when all its points are stale, so mark a run longer than one bucket.
sql(
    f"INSERT INTO snapshots(user_id,at,equity,profit,stale) SELECT '{me}',now()-interval '10 days'+n*interval '1 minute',CASE WHEN n=3333 THEN NULL WHEN n=2222 THEN 10000 ELSE 100 END,0,n BETWEEN 4400 AND 4600 FROM generate_series(1,10000) n"
)
time.sleep(5.1)
code, board, headers = a.call("public-board")
assert code == 200
history = next(p for p in board["portfolios"] if p["name"] == "Odessa")["history"]
assert len(history) <= 720, len(history)
assert any(h["equity"] == "10000" for h in history)
assert any(h["equity"] is None for h in history)
assert any(h["stale"] for h in history)
assert set(board) == {"portfolios", "serverTime", "sandbox"}
for p in board["portfolios"]:
    assert set(p) == {
        "id",
        "name",
        "equity",
        "uncommittedCash",
        "invested",
        "prizeValue",
        "profit",
        "rebuys",
        "buyInNumber",
        "holdings",
        "history",
    }
etag = next(v for k, v in headers.items() if k.lower() == "etag")
assert a.call("public-board", headers={"If-None-Match": etag})[0] == 304
# Old short passwords get a reset flow only after successful verification.
encoded = subprocess.check_output(
    [
        "docker",
        "exec",
        "bigtrout-check-api-1",
        "node",
        "--input-type=module",
        "-e",
        "import {hashPassword} from './server/auth.ts';console.log(await hashPassword('old'));",
    ],
    text=True,
).strip()
sql(f"UPDATE users SET password_hash='{encoded}' WHERE id='{me}'")
fresh = Client()
assert fresh.call("login", {"name": "Odessa", "password": "bad"})[0] == 401
code, result, _ = fresh.call("login", {"name": "Odessa", "password": "old"})
assert code == 200 and result["passwordUpgradeRequired"]
assert fresh.call("pond")[0] == 200 and fresh.call("pond")[1]["me"] is None
assert fresh.call("reset-password", {"token": result["token"], "password": "short"})[0] == 400
assert fresh.call("reset-password", {"token": result["token"], "password": "123456"})[0] == 200
assert fresh.call("reset-password", {"token": result["token"], "password": "123456"})[0] == 400
assert a.call("pond")[0] == 200 and a.call("pond")[1]["me"] is None
assert fresh.call("login", {"name": "Odessa", "password": "123456"})[0] == 200
assert fresh.call("logout", {})[0] == 200
assert fresh.call("pond")[0] == 200 and fresh.call("pond")[1]["me"] is None
print(
    "Integration passed: restricted roles, 6-character-only policy, existing-password upgrade, consent URL variants, CSRF, idempotency, reset replay/session invalidation, bounded graphs and 304 refreshes"
)
