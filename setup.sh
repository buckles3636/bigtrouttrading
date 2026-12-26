#!/bin/sh
# Start the site with Docker. Safe to run again. --demo adds invented players.
set -eu
cd "$(dirname "$0")"

demo=
case "${1-}" in
  '') ;;
  --demo) demo=1 ;;
  *) echo "Usage: ./setup.sh [--demo]" >&2; exit 2 ;;
esac
env_file=${ENV_FILE:-.env}

command -v docker >/dev/null 2>&1 || { echo "Install Docker first: https://docs.docker.com/get-docker/" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "Install the Docker Compose plugin first." >&2; exit 1; }

secret() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
# GNU and BusyBox take -d @seconds, BSD and macOS take -r seconds.
utc() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ; }
day_in_tz() { TZ="$1" date -d "@$2" +%Y-%m-%d 2>/dev/null || TZ="$1" date -r "$2" +%Y-%m-%d; }
noon_secs() {
  TZ="$1" date -d "$2 12:00:00" +%s 2>/dev/null \
    || TZ="$1" date -j -f '%Y-%m-%d %H:%M:%S' "$2 12:00:00" +%s
}
three_months_after() {
  echo "$1" | awk -F'-' '{
    y = $1; m = $2 + 3; d = $3 + 0
    if (m > 12) { m -= 12; y++ }
    if (d > 28) d = 28
    printf "%04d-%02d-%02d\n", y, m, d
  }'
}

if [ ! -f "$env_file" ]; then
  tz=${TIMEZONE:-$(sed -n 's/^TIMEZONE=//p' .env.example | head -n 1)}
  tz=${tz:-America/Chicago}
  now=$(date -u +%s)
  today=$(day_in_tz "$tz" "$now")
  start_day=$today
  # Invented history covers the 88 days before today.
  [ -z "$demo" ] || start_day=$(day_in_tz "$tz" $((now - 88 * 86400)))
  start_secs=$(noon_secs "$tz" "$start_day")
  # If setup runs before local noon, open from yesterday's noon so trades are accepted right away.
  if [ -z "$demo" ] && [ "$start_secs" -gt "$now" ]; then
    start_secs=$(noon_secs "$tz" "$(day_in_tz "$tz" $((start_secs - 86400)))")
  fi
  start=$(utc "$start_secs")
  end=$(utc "$(noon_secs "$tz" "$(three_months_after "$today")")")
  (
    umask 077
    # printf is built into the shell, so no secret shows up in the process list.
    while IFS= read -r line; do
      case $line in
        REGISTRATION_PASSWORD=) line=$line$(secret 8) ;;
        TIMEZONE=*) line="TIMEZONE=$tz" ;;
        COMPETITION_START=) line=$line$start ;;
        COMPETITION_END=) line=$line$end ;;
        DB_PASSWORD= | API_DB_PASSWORD= | WORKER_DB_PASSWORD= | RATE_LIMIT_SECRET=)
          line=$line$(secret 32) ;;
      esac
      printf '%s\n' "$line"
    done <.env.example >"$env_file.new"
  )
  mv "$env_file.new" "$env_file"
  echo "Created $env_file with new secrets."
fi

if [ -f .secrets/alpaca.json ] && ! grep -q '^ALPACA_KEY=.' "$env_file"; then
  echo "Copy the key and secret in .secrets/alpaca.json to ALPACA_KEY and ALPACA_SECRET in $env_file, then delete that file." >&2
  exit 1
fi

# The containers run as their own user and must be able to read the rules.
chmod a+r docs/RULES.md 2>/dev/null || true

compose() { docker compose --env-file "$env_file" "$@"; }
compose up -d --build --wait
[ -z "$demo" ] || compose run --rm --no-deps setup node scripts/demo.ts --if-empty
admin=$(compose run --rm --no-deps setup node scripts/admin.ts create "Pond Keeper" --if-none)

echo
echo "Ready: $(compose exec -T api printenv APP_ORIGIN)"
echo "Joining password: $(compose exec -T api printenv REGISTRATION_PASSWORD)"
[ -z "$admin" ] || printf '\n%s\n' "$admin"
