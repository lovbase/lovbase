# The self-hosted image (docker-compose.private.yml): one Node process, app/server.mjs, serving the
# web app and the API and running jobs and maintenance itself. Its databases are SQLite files under
# DATA_DIR, so mount a volume there. The hosted product does not use this image — it runs as a
# Cloudflare Worker (app/wrangler.jsonc). Build with Bun, run with Node. The sandbox that runs
# generated apps is a separate service (sandbox/), not this image.
FROM oven/bun:1 AS build
WORKDIR /src
COPY package.json bun.lock ./
COPY api/package.json api/
COPY app/package.json app/
COPY core/package.json core/
COPY sandbox/package.json sandbox/
COPY sandbox/runner/package.json sandbox/runner/
COPY templates/package.json templates/
RUN bun install --frozen-lockfile

COPY core core
COPY sandbox/src sandbox/src
COPY sandbox/template sandbox/template
COPY templates templates
COPY api api
# rspack bundles the backend (SWC emits the decorator metadata api/src/di.ts reads) and tsc emits the
# types the web app compiles against. The app build has to come second: it imports @lovbase/api.
RUN cd api && bun run build

COPY app app
# Anything the browser bundle needs is inlined by `vite build`, so it has to exist at BUILD time —
# a runtime service variable arrives far too late. Docker will not pass one through without an
# explicit ARG, which is why setting VITE_* on the host alone silently does nothing.
ARG VITE_POSTHOG_KEY=""
ARG VITE_POSTHOG_HOST=""
ARG VITE_GITHUB_URL=""
ENV VITE_POSTHOG_KEY=$VITE_POSTHOG_KEY \
    VITE_POSTHOG_HOST=$VITE_POSTHOG_HOST \
    VITE_GITHUB_URL=$VITE_GITHUB_URL
RUN cd app && bun run build

FROM node:22.22.3-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
# Bun installs into a shared store at the workspace root and symlinks each package's node_modules
# into it, so the runtime keeps the same relative layout: /srv/node_modules + /srv/{api,app,core}.
WORKDIR /srv/app
COPY --from=build /src/node_modules /srv/node_modules
COPY --from=build /src/core /srv/core
COPY --from=build /src/api/node_modules /srv/api/node_modules
COPY --from=build /src/api/package.json /srv/api/
COPY --from=build /src/api/dist /srv/api/dist
COPY --from=build /src/app/node_modules ./node_modules
COPY --from=build /src/app/package.json /src/app/server.mjs ./
COPY --from=build /src/app/dist ./dist
EXPOSE 3008
CMD ["node", "server.mjs"]
