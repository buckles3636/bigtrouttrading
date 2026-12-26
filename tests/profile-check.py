#!/usr/bin/env python3
"""Public history checks against the disposable bigtrout-check database only."""

import json, subprocess, urllib.request, urllib.error, uuid

BASE = "http://localhost:18101/api/"


def sql(s):
    return subprocess.check_output(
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
        input=s,
        text=True,
    ).strip()


def get(path):
    with urllib.request.urlopen(BASE + path) as r:
        return json.load(r)


users = get("public-board")["portfolios"]
odessa = next(p["id"] for p in users if p["name"] == "Odessa")
marlow = next(p["id"] for p in users if p["name"] == "Marlow")
assert uuid.UUID(odessa)
for who, n in [(odessa, 121), (marlow, 1)]:
    values = []
    for i in range(n):
        d = {
            "type": "trade",
            "quantity": "1" if i % 2 else "-1",
            "price": "1",
            "fee": "0",
            "platform": "Fixture exchange",
            "executedAt": "2026-10-01T00:00:00Z",
            "note": "PRIVATE NOTE",
            "instrument": {
                "id": "fixture:stock",
                "label": "Fixture Stock",
                "kind": "stock",
                "multiplier": "1",
                "provider": "manual",
                "providerId": "",
            },
        }
        values.append(
            "('%s','%s','%s','%s','2026-10-01 00:00:00.%06d+00',%s)"
            % (
                uuid.uuid4(),
                who,
                uuid.uuid4(),
                json.dumps(d),
                123000 + i,
                "'2026-10-02 00:00:00+00'" if i == 3 else "NULL",
            )
        )
    sql(
        "INSERT INTO events(id,user_id,request_id,data,published_at,voided_at) VALUES "
        + ",".join(values)
    )
expected = sql(
    "SELECT id FROM events WHERE user_id='%s' AND data->>'type'='trade' ORDER BY published_at DESC,id DESC"
    % odessa
).splitlines()
seen = []
cursor = None
removed = 0
pages = 0
while True:
    page = get("public-profiles/" + odessa + ("?before=" + cursor if cursor else ""))
    pages += 1
    assert page["person"] == {"id": odessa, "name": "Odessa"}
    assert len(page["trades"]) <= 50
    assert "PRIVATE" not in json.dumps(page) and "password" not in json.dumps(page)
    seen.extend(t["id"] for t in page["trades"])
    removed += sum(bool(t["voidedAt"]) for t in page["trades"])
    cursor = page["nextCursor"]
    if not cursor:
        break
assert seen == expected and len(seen) == 121 and removed == 1 and pages == 3
for path, status in [
    ("public-profiles/not-a-uuid", 400),
    ("public-profiles/" + str(uuid.uuid4()), 404),
    ("public-profiles/" + marlow + "?before=" + seen[0], 400),
]:
    try:
        get(path)
        raise AssertionError(path)
    except urllib.error.HTTPError as e:
        assert e.code == status, (path, e.code)
print(
    "Public profiles passed: 121 trades over 3 pages, sub-millisecond cursor ordering, correction retention, user separation, private-field exclusion and private-route rejection"
)
