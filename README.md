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

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm dev
```

- Web: http://localhost:3000 (`/en` and `/pt-BR`; the unit preference is a cookie until the user row exists)
- Server liveness: http://localhost:3001/healthz
- Server readiness: http://localhost:3001/readyz

The server reads the process environment only (it does not load a `.env` file). `.env.example` lists the variables. Production startup (`pnpm --filter @pitcrew/server start`, and the container) requires `NODE_ENV` and `DATABASE_URL` (a `postgres://` or `postgresql://` URL). `pnpm dev` runs a small TypeScript entry that sets `NODE_ENV=development` only when it is unset. Host, port, log level, and CORS stay on the Zod defaults. Turbo passes `NODE_ENV`, `HOST`, `PORT`, `LOG_LEVEL`, `CORS_ORIGINS`, and `DATABASE_URL` through to that dev task when they are already set. Apply schema changes with `pnpm --filter @pitcrew/server db:migrate`.

Biome is the only linter and formatter. `pnpm lint` is `biome check`.
