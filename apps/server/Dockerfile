# Build from the repository root:
#   docker build -f apps/server/Dockerfile -t pitcrew-server .

FROM node:24.23.0-bookworm-slim AS build

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src

RUN corepack enable && corepack prepare pnpm@10.34.9 --activate

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/ibt-parser/package.json packages/ibt-parser/package.json
COPY packages/setup-parser/package.json packages/setup-parser/package.json
RUN pnpm fetch

COPY . .
RUN pnpm install --offline --frozen-lockfile
RUN pnpm --filter @pitcrew/server... build
RUN pnpm --filter @pitcrew/server deploy --prod --legacy /out

FROM node:24.23.0-bookworm-slim AS runner

RUN groupadd --gid 10001 pitcrew \
  && useradd --uid 10001 --gid 10001 --home-dir /home/pitcrew --create-home --shell /usr/sbin/nologin pitcrew

WORKDIR /app
COPY --from=build --chown=10001:10001 /out /app

USER 10001

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3001

EXPOSE 3001

# Migrations are applied with the packaged CLI, not the source `db:migrate` script:
#   node dist/db/migrate-cli.js
# NODE_ENV is set above. DATABASE_URL must be provided at runtime.
CMD ["node", "dist/index.js"]
