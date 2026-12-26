# Big Trout Trading

Private investing competition with a public simulated-money sandbox. React/TypeScript frontend, Fastify API, PostgreSQL ledger and Alpaca/Coinbase/Kalshi pricing.

- [Website](https://example.com)
- [Sandbox](https://example.com/dev/)
- [Design and unresolved policies](docs/PLAN.md)
- [Current rules](docs/RULES.md)
- [Operations](docs/RUNBOOK.md)
- [Sandbox operations](docs/SANDBOX.md)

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

The build writes the main site to `dist/` and the sandbox to `dist-dev/`. Follow the runbook for environment setup and deployment. Keep credentials, database backups, build output and local verification artifacts outside version control.

The plan and runbook distinguish supported instruments from feed limitations and unfinished final-reconciliation work. Current rankings remain provisional.
