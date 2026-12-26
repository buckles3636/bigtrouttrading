<h1><img src="public/favicon.svg" alt="Big Trout logo" width="36" height="36" valign="middle"> Big Trout Trading</h1>

Self-hosted trading competition tracker with a shared trade tape, live valuations, and public standings, running live at [example.com](https://example.com).

[![CI](https://github.com/buckles3636/bigtrouttrading/actions/workflows/ci.yml/badge.svg)](https://github.com/buckles3636/bigtrouttrading/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

![Big Trout home page with countdown banner, player summary, and live standings charts](docs/images/home.webp)

## Run it

```sh
./setup.sh --demo   # start on http://localhost:8100 with 8 fictional players
./setup.sh          # start an empty competition on http://localhost:8100
```

`./setup.sh` creates `.env` with generated secrets and noon competition dates, builds and starts the Docker Compose stack, and prints the site URL, the player joining password, and a 24-hour link to set the first admin password (`Pond Keeper`). See [docs/HOSTING.md](docs/HOSTING.md) for HTTPS, live stock prices, email, backups, updates, and practice mode.

## What it does

- Tracks stocks, ETFs, options, crypto, Coinbase US perpetual futures, Kalshi prediction contracts, and custom assets.
- Replays an append-only ledger of trades, cash movements, fees, withdrawals, and automatic rebuys when total value drops below the rebuy line.
- Prices open positions every minute from Alpaca, Coinbase, and Kalshi, and settles finalized Kalshi contracts automatically.
- Plots portfolio value against money put in across full-history and windowed charts, plus a fullscreen grid of every player.
- Requires players to accept a SHA-256 hashed copy of `docs/RULES.md` before trading and re-accept after rule changes.
- Gives admins an edit, add, and remove flow with a before/after standing preview, a public reason on the tape, and an audit log.
- Supports optional SMTP password resets and an isolated `/dev/` sandbox for practice.

## Screens

<table>
  <tr>
    <td align="center"><img src="docs/images/profile.webp" alt="Player profile showing gain and loss chart areas and a stepped rebuy baseline"><br><sub>Player profile</sub></td>
    <td align="center"><img src="docs/images/ticker.webp" alt="Fullscreen ticker grid displaying all eight demo players and their live charts"><br><sub>Fullscreen ticker</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/admin-edit.webp" alt="Admin correction preview modal comparing a player's value, gain, and rank before and after an edit"><br><sub>Admin edit preview</sub></td>
    <td align="center"><img src="docs/images/phone.webp" alt="Mobile standings view on a 390 px screen showing ranked player cards and charts" width="145"><br><sub>Phone view</sub></td>
  </tr>
</table>

## How it is built

```mermaid
flowchart LR
  Browser --> API["API (Fastify)"]
  API --> DB[("PostgreSQL")]
  Worker --> DB
  Worker --> Feeds["Alpaca · Coinbase · Kalshi"]
```

React 19 and TypeScript on the frontend, Fastify 5 and Node 24 on the server, PostgreSQL 17 for storage, Docker Compose for deployment.

## Worth a look

- **Append-only ledger with replayed corrections**: editing or removing an entry voids it and writes a replacement in place so replay produces the corrected history ([server/corrections.ts](server/corrections.ts)).
- **Exact decimal money**: cash, quantities, fees, multipliers, and P&L use `Decimal` arithmetic instead of binary floats ([server/ledger.ts](server/ledger.ts)).
- **A price feed failure never becomes zero**: missing, crossed, or closing quotes stay unpriced or stale rather than marking a holding at `$0` and firing a false rebuy ([server/pricing.ts](server/pricing.ts)).
- **Least-privilege database roles**: `setup` runs migrations as database owner, then grants `trout_api` and `trout_worker` only the table and column operations each process uses ([scripts/setup.ts](scripts/setup.ts)).
- **Settings in one place**: every environment variable is parsed and validated once at startup with Zod, including cross-field competition checks ([server/config.ts](server/config.ts)).

## Development

Requires Node 24 and PostgreSQL.

```sh
npm ci
npm test                  # unit tests
npm run build             # typecheck and build dist/ and dist-dev/
npm run format:check      # Prettier check
TEST_DATABASE_URL=... npm run test:integration
TEST_DATABASE_URL=... npm run test:browser
```

## License

[MIT](LICENSE)
