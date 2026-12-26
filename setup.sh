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
three_months_after() {
  echo "$1" | awk -F'[-T]' '{
    y = $1; m = $2 + 3; d = $3 + 0
    if (m > 12) { m -= 12; y++ }
    if (d > 28) d = 28
    printf "%04d-%02d-%02dT%s\n", y, m, d, $4
  }'
}

if [ ! -f "$env_file" ]; then
  now=$(date -u +%s)
  start=$(utc "$now")
  end=$(three_months_after "$start")
  # Invented history covers the 88 days before today.
  [ -z "$demo" ] || start=$(utc $((now - 88 * 86400)))
  (
    umask 077
    sed -e "s|^REGISTRATION_PASSWORD=\$|REGISTRATION_PASSWORD=$(secret 8)|" \
      -e "s|^COMPETITION_START=\$|COMPETITION_START=$start|" \
      -e "s|^COMPETITION_END=\$|COMPETITION_END=$end|" \
      -e "s|^DB_PASSWORD=\$|DB_PASSWORD=$(secret 32)|" \
      -e "s|^API_DB_PASSWORD=\$|API_DB_PASSWORD=$(secret 32)|" \
      -e "s|^WORKER_DB_PASSWORD=\$|WORKER_DB_PASSWORD=$(secret 32)|" \
      -e "s|^RATE_LIMIT_SECRET=\$|RATE_LIMIT_SECRET=$(secret 32)|" \
      .env.example >"$env_file.new"
  )
  mv "$env_file.new" "$env_file"
  echo "Created $env_file with new secrets."
fi

# The containers run as their own user and must be able to read the rules.
chmod a+r docs/RULES.md 2>/dev/null || true

compose() { docker compose --env-file "$env_file" "$@"; }
compose up -d --build --wait
[ -z "$demo" ] || compose run --rm --no-deps setup node scripts/demo.ts --if-empty

echo
echo "Ready: $(compose exec -T api printenv APP_ORIGIN)"
echo "Joining password: $(compose exec -T api printenv REGISTRATION_PASSWORD)"
