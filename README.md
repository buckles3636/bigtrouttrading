# Big Trout Trading

A private investing competition: React frontend, Fastify API, PostgreSQL ledger and Alpaca/Coinbase/Kalshi pricing.

```sh
./setup.sh          # start a competition on http://localhost:8100
./setup.sh --demo   # the same, filled with invented players
```

## Admin

The first `./setup.sh` creates the account "Pond Keeper" and prints a link to choose its password. It does not play. Its page, at `#admin`, adds, corrects and removes entries, records prices and makes password-reset links. Every correction needs a reason that players see next to it, and every action is logged.

`scripts/admin.ts` does the same from the command line: `create`, `promote` or `reset`, each with a name.

## Mail

Set `SMTP_URL` and `MAIL_FROM` in `.env` and run `./setup.sh` again. Players can then add an email address and reset a forgotten password themselves. Without mail, print a one-time reset link:

```sh
docker compose run --rm --no-deps setup node scripts/admin.ts reset "Player Name"
```

## Development

Use Node.js 24 and PostgreSQL, or Docker Compose.

```sh
npm ci
npm test
npm run build
```

`npm run format` applies Prettier; `npm run format:check` verifies it.

## Layout

- `server/`: `index.ts` starts the app built in `app.ts`; HTTP routes are in `routes/`, the money rules in `ledger.ts`, and every environment variable is read in `config.ts`.
- `shared/`: types and input parsing used by both server and browser.
- `src/`: the React frontend.

Competition dates, time zone, stake, rebuy line and rules file are settings. See [.env.example](.env.example).

The build writes the main site to `dist/` and the sandbox to `dist-dev/`. Keep credentials and database backups outside version control.
