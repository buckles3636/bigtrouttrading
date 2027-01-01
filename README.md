<h1><img src="public/favicon.svg" alt="" width="36" height="36" valign="middle"> Big Trout Trading</h1>

Run a trading competition with your friends. Everyone starts with the same stake, posts their trades, and the standings move with the market.

[![CI](https://github.com/buckles3636/bigtrouttrading/actions/workflows/ci.yml/badge.svg)](https://github.com/buckles3636/bigtrouttrading/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

![Big Trout home page with countdown banner, player summary, and live standings charts](docs/images/home.webp)

## Run it

You need Docker.

```sh
git clone https://github.com/buckles3636/bigtrouttrading.git
cd bigtrouttrading
./setup.sh --demo
```

Open http://localhost:8100 and look around with eight invented players. The script also prints the password for joining and a link for the admin account.

To start your own competition, clear the demo and run setup without it. This deletes everything in the database:

```sh
docker compose down -v && rm .env
./setup.sh
```

[Hosting guide](docs/HOSTING.md): your own domain, stock prices, email, backups and updates.

## Where prices come from

| What you trade | Source | Account |
| --- | --- | --- |
| Stocks, ETFs, options | [Alpaca](https://alpaca.markets) | Free account, needs a key |
| Crypto and crypto futures | [Coinbase](https://www.coinbase.com) | None |
| Kalshi and sportsbook bets | [Kalshi](https://kalshi.com) | None |

For live stock prices, [create a free Alpaca account](https://app.alpaca.markets/signup), make an API key and add it to `.env` ([how](docs/HOSTING.md#stock-and-option-prices)). Without a key, everything else still works, but stocks and options have no live price: an admin reviews each position, and until then the player's total shows "Awaiting price".

## What it does

- Tracks stocks, ETFs, options, crypto, crypto futures, Kalshi bets, sportsbook bets, parlays and custom assets.
- Reads trade and bet-slip screenshots into an editable review screen, matching bets to Kalshi and the existing feeds (optional, with an OpenAI key).
- Updates prices every minute and settles finished Kalshi bets by itself.
- Charts what each player has against what they put in.
- Tops up a player who falls below a set amount, and counts that money against them.
- Shows every trade to everyone, including corrections and the reason for them.
- Lets an admin add, fix or remove a trade, with a preview of the new standings.
- Asks every player to accept the rules, and asks again when they change.
- Resets forgotten passwords by email, if you add a mail account.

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
  <tr>
    <td align="center" colspan="2"><img src="docs/images/screenshot-review.webp" alt="Screenshot review modal showing matched Kalshi contracts, closest-line notice, and editable amounts before posting" width="420"><br><sub>Screenshot review</sub></td>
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

- **Append-only ledger with replayed corrections**: editing or removing a trade voids the old row and replays history with the replacement ([server/corrections.ts](server/corrections.ts)).
- **Exact decimal money**: cash, prices, quantities, and fees use decimal math instead of floating-point numbers ([server/ledger.ts](server/ledger.ts)).
- **A price feed failure never becomes zero**: bad or missing quotes leave a holding unpriced instead of turning it into a false loss ([server/pricing.ts](server/pricing.ts)).
- **Least-privilege database roles**: setup runs migrations as owner, then gives the web server and worker only the table permissions they need ([scripts/setup.ts](scripts/setup.ts)).
- **Settings in one place**: every environment variable is read and checked once at startup ([server/config.ts](server/config.ts)).

## Development

Requires Node 24 and Docker for the database tests.

```sh
npm ci
npm test
npm run build
npm run format:check
```

The integration and browser tests need a throwaway Postgres container (wait a few seconds for it to finish starting):

```sh
docker run --rm -d --name trout-test -p 127.0.0.1:5433:5432 -e POSTGRES_PASSWORD=test postgres:17-alpine
export TEST_DATABASE_URL=postgres://postgres:test@localhost:5433/postgres
npm run test:integration
npm run test:browser      # needs: npm run build && npx playwright install chromium
docker stop trout-test
```

## License

[MIT](LICENSE)
