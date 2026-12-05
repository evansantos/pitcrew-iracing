# PitCrew v2

Noncommercial iRacing companion. Decisions for the rebuild are in [docs/adr/0001-rebuild.md](docs/adr/0001-rebuild.md). The legacy app is frozen on `main` and tagged `legacy-final`.

There is no `apps/relay` in this skeleton. The relay runtime is chosen in EVA-7, and the relay package is created after that.

## Layout

```
apps/web        Next.js 16, React 19, Tailwind v4, shadcn/ui
apps/server     Fastify 5
packages/protocol   Zod 4 wire contract, JSON Schema via z.toJSONSchema
packages/core
packages/ibt-parser     placeholder until EVA-9
packages/setup-parser   placeholder until the setup fixture work
```

## Requirements

- Node.js 24 (see `.nvmrc`)
- pnpm 10 (see `packageManager` in `package.json`)
- Postgres 16 or newer, local, for `pnpm dev`

The server reads the process environment only. It does not load a `.env` file. `.env.example` lists the variables. `DATABASE_URL` is required in every environment, including dev. Production startup (`pnpm --filter @pitcrew/server start`, and the container) also requires `NODE_ENV`. `pnpm dev` sets `NODE_ENV=development` only when it is unset. Host, port, log level, and CORS stay on the Zod defaults. Turbo passes `NODE_ENV`, `HOST`, `PORT`, `LOG_LEVEL`, `CORS_ORIGINS`, and `DATABASE_URL` through to that dev task when they are already set.

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

### Local Postgres

Docker:

```bash
docker run --name pitcrew-postgres --detach --rm --publish 127.0.0.1:5432:5432 \
  --env POSTGRES_USER=pitcrew \
  --env POSTGRES_PASSWORD=pitcrew \
  --env POSTGRES_DB=pitcrew \
  postgres:16-alpine
```

A native Postgres install works too. Create a database named `pitcrew` and a role that can connect to it, then use that role in `DATABASE_URL`.

### Set NODE_ENV and DATABASE_URL

`pnpm dev` fills in `NODE_ENV` when it is unset. The migration command uses the same config as the server, so set both before migrating.

POSIX (bash, zsh):

```bash
export NODE_ENV=development
export DATABASE_URL='postgresql://pitcrew:pitcrew@127.0.0.1:5432/pitcrew'
```

PowerShell:

```powershell
$env:NODE_ENV = 'development'
$env:DATABASE_URL = 'postgresql://pitcrew:pitcrew@127.0.0.1:5432/pitcrew'
```

### Apply migrations, then start the app

From a source checkout, after `pnpm install`, the dev script uses `tsx`:

```bash
pnpm --filter @pitcrew/server db:migrate
pnpm dev
```

That `db:migrate` script is not what deploy runs. The production image has no `tsx` and no `src/`. Deploy applies migrations by running the built CLI inside the packaged server, which contains `dist/db/migrate-cli.js` and the `drizzle/` SQL:

```bash
node dist/db/migrate-cli.js
```

That process needs `NODE_ENV` and `DATABASE_URL`. The image sets `NODE_ENV=production`. It does not choose a database host.

- Web: http://localhost:3000 (`/en` and `/pt-BR`; the unit preference is a cookie until the user row exists)
- Server liveness: http://localhost:3001/healthz
- Server readiness: http://localhost:3001/readyz

Biome is the only linter and formatter. `pnpm lint` is `biome check`.
