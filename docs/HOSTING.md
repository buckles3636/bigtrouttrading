# Hosting Big Trout Trading

Run `./setup.sh` once to generate `.env` and start the containers on `http://127.0.0.1:8100`. Edit `.env` and run `./setup.sh` again whenever you change a setting.

## Settings that matter

All settings live in `.env` (copied from [.env.example](../.env.example)):

| Setting | Purpose | Default |
| --- | --- | --- |
| `APP_ORIGIN` | Web address players open; turns on HTTPS cookies and checks where changes come from | `http://localhost:8100` |
| `PORT`, `BIND_ADDRESS` | Port and network address (`127.0.0.1` behind a proxy, `0.0.0.0` on a LAN) | `8100`, `127.0.0.1` |
| `REGISTRATION_PASSWORD` | Shared password players need to join | Generated |
| `COMPETITION_START`, `COMPETITION_END` | Start and end times in UTC (`setup.sh` sets noon in `TIMEZONE`) | Generated |
| `COMPETITION_RESULTS_UNTIL` | Kalshi bets that finish by this UTC time count at their result, not their price at the end. Say so in your own `RULES_FILE` | The end time |
| `TIMEZONE` | Time zone for dates in rules, banners, and charts | `America/Chicago` |
| `STAKE`, `REBUY_BELOW` | Starting dollars and automatic rebuy line (do not change `STAKE` after players join) | `100`, `20` |
| `RULES_FILE` | Rules file shown to players and mounted read-only | `./docs/RULES.md` |
| `ACCEPTED_RULES_VERSIONS` | Comma-separated hashes of older rules that still count as accepted | Empty |

## HTTPS with a reverse proxy

Keep `BIND_ADDRESS=127.0.0.1`, set `APP_ORIGIN=https://pond.example.com` in `.env`, run `./setup.sh`, and forward traffic to `127.0.0.1:8100`. With Caddy:

```caddy
pond.example.com {
    reverse_proxy 127.0.0.1:8100
}
```

Any proxy that preserves the browser's `Origin` header works (nginx, Traefik, Apache, Cloudflare Tunnel).

## Stock and option prices

Coinbase (crypto and US perpetual futures) and Kalshi (prediction contracts) work without an API key. Stocks, ETFs, and options need a free Alpaca Markets account:

1. Create a free account at [app.alpaca.markets/signup](https://app.alpaca.markets/signup).
2. In the Alpaca dashboard, open **API Keys** in the right-hand sidebar, generate a key pair, and copy the key and the secret.
3. In `.env`, set `ALPACA_KEY` and `ALPACA_SECRET`:

   ```env
   ALPACA_KEY=your-key
   ALPACA_SECRET=your-secret
   ALPACA_STOCK_FEED=iex
   ALPACA_OPTION_FEED=indicative
   ```

4. Run `./setup.sh` to apply.

The free **Basic** plan is enough. It gives live stock prices from the IEX exchange and "indicative" option prices, which can differ a little from the market. With a paid Alpaca plan, set `ALPACA_STOCK_FEED=sip` and `ALPACA_OPTION_FEED=opra` instead.

Coinbase and Kalshi need no account. Alpaca is the only stock source built in. To use another one, start with [server/alpaca.ts](../server/alpaca.ts) and [server/pricing.ts](../server/pricing.ts), where the feeds are picked.

Only the `worker` container receives `ALPACA_KEY` and `ALPACA_SECRET`.

## Email

Optional. Without SMTP, admins hand out password-reset links from `#admin` or the command line. To let players confirm an email address and reset forgotten passwords themselves, set both variables in `.env` and run `./setup.sh`:

```env
SMTP_URL=smtps://user:password@smtp.example.com:465
MAIL_FROM=Big Trout <mail@example.com>
```

URL-encode special characters in the username or password (for example `@` as `%40`). Only the `worker` container receives `SMTP_URL`.

## Screenshot entry

Optional. Without an OpenAI key, the screenshot tab is hidden and players enter trades by hand.

1. Create an API key at [platform.openai.com/api-keys](https://platform.openai.com/api-keys).
2. Add it to `.env` (or mount a secret file into the `api` container and set `OPENAI_API_KEY_FILE`):

   ```env
   OPENAI_API_KEY=sk-...
   ```

3. Run `./setup.sh` to apply.

Screenshots are sent to OpenAI (`gpt-5.4-mini`) to be read and are never saved by Big Trout. Expect roughly a fraction of a cent per screenshot. Built-in limits cap usage at 20 reads per player per day (UTC) and 100 reads per day across the competition. Only the `api` container receives `OPENAI_API_KEY` or `OPENAI_API_KEY_FILE`.

## First admin and password help

The first `./setup.sh` creates `Pond Keeper`, an admin-only account that does not appear in standings, and prints a 24-hour link to choose its password. Open `#admin` after signing in.

From the server, `scripts/admin.ts` manages admins and issues 1-hour password-reset links:

```sh
docker compose run --rm --no-deps setup node scripts/admin.ts create "Name"
docker compose run --rm --no-deps setup node scripts/admin.ts promote "Player Name"
docker compose run --rm --no-deps setup node scripts/admin.ts reset "Player Name"
```

Admin passwords require at least 12 characters and sign out after 12 hours.

## Backup and restore

Create a PostgreSQL custom-format dump:

```sh
docker compose exec -T db sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > bigtrout.dump
```

Restore a dump (stops the app containers, replaces the database contents, and runs `./setup.sh` to verify roles and start the stack):

```sh
docker compose stop api worker && docker compose exec -T db sh -c 'pg_restore --clean --if-exists --no-owner --no-acl -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < bigtrout.dump && ./setup.sh
```

Store `.env` and `.dump` files outside Git.

## Updating

```sh
git pull && ./setup.sh
```

`./setup.sh` keeps `.env`, rebuilds the image, updates the database, and restarts the containers.

## Starting over

To clear everything in the database (for example after trying `--demo`) and begin a fresh competition:

```sh
docker compose down -v && rm .env
./setup.sh
```

## Practice mode

`APP_ENV=sandbox` serves a simulated-money copy under `/dev/` with separate `/dev` cookies, an open schedule, and a 15-second worker loop. It refuses to start unless `DB_NAME=bigtrout_dev`.

To run a practice stack beside a live one, copy `.env` to `.dev.env`, set `APP_ENV=sandbox`, `DB_NAME=bigtrout_dev`, `PORT=8102`, and `APP_ORIGIN=http://localhost:8102`, then start it under its own Compose project name:

```sh
ENV_FILE=.dev.env COMPOSE_PROJECT_NAME=bigtrout-dev ./setup.sh --demo
```

Open `http://localhost:8102/dev/` (or proxy `/dev/*` from your main domain to `127.0.0.1:8102`).
