# Build from the repository root:
#   docker build -f apps/server/Dockerfile -t pitcrew-server .

FROM node:24.23.0-bookworm-slim AS build

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src

RUN corepack enable && corepack prepare pnpm@10.34.9 --activate

COPY . .
RUN pnpm install --frozen-lockfile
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

CMD ["node", "dist/index.js"]
