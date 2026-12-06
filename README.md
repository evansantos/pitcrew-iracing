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

The server reads the process environment only (it does not load a `.env` file). `.env.example` lists the variables. Production startup (`pnpm --filter @pitcrew/server start`, and the container) requires `NODE_ENV`. `pnpm dev` runs a small TypeScript entry that sets `NODE_ENV=development` only when it is unset. Host, port, log level, and CORS stay on the Zod defaults. Turbo passes `NODE_ENV`, `HOST`, `PORT`, `LOG_LEVEL`, and `CORS_ORIGINS` through to that dev task when they are already set.

### Web sign-in

The web app signs users in with Clerk. Copy `apps/web/.env.example` to `apps/web/.env.local` and set `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`. Without them the app still builds and serves its public pages, and the header says sign-in isn't set up. `NEXT_PUBLIC_API_URL` points the app at the server (default `http://localhost:3001` outside production; a production build must set it). Every API and socket URL comes from `apps/web/lib/env.ts`.

For the server to accept the web app's tokens, set the server's `AUTH_ISSUER` to the same Clerk instance and `AUTH_AUTHORIZED_PARTIES` to the web origin (for example `http://localhost:3000`). `/sessions` needs a signed-in user and sends a signed-out visitor to `/<locale>/sign-in`. Clerk's own sign-in screens are in English for now.

Biome is the only linter and formatter. `pnpm lint` is `biome check`.
