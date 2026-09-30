# Big Trout Trading

A private investing competition with a public simulated-money sandbox. React and TypeScript frontend, Fastify API, PostgreSQL ledger, and Alpaca/Coinbase/Kalshi market pricing.

- Website: https://example.com
- Sandbox: https://example.com/dev/
- Design: [docs/PLAN.md](docs/PLAN.md)
- Current rules: [docs/RULES.md](docs/RULES.md)
- Operations: [docs/RUNBOOK.md](docs/RUNBOOK.md)
- Sandbox operations: [docs/SANDBOX.md](docs/SANDBOX.md)

## Development

Requires Node.js 24 and PostgreSQL, or Docker Compose.

```sh
npm ci
npm test
npm run build
```

The build generates the main site in `dist/` and the sandbox in `dist-dev/`. See the runbook for environment configuration and deployment. Credentials, database backups, build output and local verification artifacts are intentionally excluded from version control.

This is an evolving competition tracker. See the plan and runbook for supported instrument types, data-feed limitations and unfinished final-reconciliation features.
