# The Atlas server. Build it from the repository root: docker build -t atlas .
# Settings are environment variables only; packages/server/README.md lists them.

FROM node:26-slim AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/

FROM manifests AS build
RUN npm ci --ignore-scripts --no-audit --no-fund --include-workspace-root -w @atlas/core -w @atlas/server
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY packages/server packages/server
RUN npm run build -w @atlas/core -w @atlas/server && chmod 755 packages/server/dist/cli.js

FROM manifests AS production
RUN npm ci --ignore-scripts --no-audit --no-fund --omit=dev -w @atlas/core -w @atlas/server

FROM node:26-slim
# ATLAS_ALLOWED_HOSTS has no default: the server does not start until it is told the names it answers to.
ENV NODE_ENV=production ATLAS_HOST=0.0.0.0 ATLAS_PORT=4317 ATLAS_DB=/data/atlas.db
WORKDIR /app
COPY --from=production /app ./
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/server/dist packages/server/dist
RUN ln -s /app/packages/server/dist/cli.js /usr/local/bin/atlas && mkdir -m 700 /data && chown node:node /data
USER node
# The database and the backups made before a migration: all the server writes.
VOLUME /data
EXPOSE 4317
# /health needs no token, but like every route it answers only to a name in ATLAS_ALLOWED_HOSTS.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD ["node", "-e", "const host = (process.env.ATLAS_ALLOWED_HOSTS ?? '').split(',').map((name) => name.trim()).find(Boolean) ?? 'localhost'; require('node:http').get({ host: '127.0.0.1', port: process.env.ATLAS_PORT, path: '/health', headers: { host } }, (answer) => process.exit(answer.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]
# "docker run <image> device list" runs any other atlas command.
ENTRYPOINT ["atlas"]
CMD ["serve"]
