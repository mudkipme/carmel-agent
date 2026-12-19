# carmel-agent server image: the bundled API + built web client. Agent bash runs
# in a separate per-agent sandbox container built from Dockerfile.runner, so this
# image only needs Node and the host-side file/search tooling.
FROM node:24-trixie-slim AS deps

WORKDIR /app

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN apt-get update && \
  apt-get install -y --no-install-recommends g++ make python3 && \
  rm -rf /var/lib/apt/lists/* && \
  corepack enable && \
  corepack prepare pnpm@11.20.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json .oxlintrc.json ./
COPY packages/client/package.json packages/client/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/shared/package.json packages/shared/package.json

FROM deps AS build

RUN pnpm install --frozen-lockfile

COPY packages packages

# Local checkouts can have restrictive file modes. Runtime files must remain
# readable when Compose runs the server under the host user's numeric UID.
RUN chmod -R a+rX /app && pnpm build

# The server is bundled with its dependencies, so the image needs the Node binary
# but not npm or node_modules.
FROM debian:trixie-slim AS app

WORKDIR /app

# ripgrep and fd back the server-side grep/find tools, which Pi runs as host
# processes and would otherwise download at first use. Everything an agent
# reaches from bash belongs in Dockerfile.runner, not here.
RUN apt-get update && \
  apt-get install -y --no-install-recommends fd-find ripgrep && \
  rm -rf /var/lib/apt/lists/* && \
  groupadd --gid 1000 node && \
  useradd --uid 1000 --gid node --create-home node

COPY --from=deps /usr/local/bin/node /usr/local/bin/node

ENV NODE_ENV="production"
ENV HOST="0.0.0.0"
ENV PORT="8797"
ENV CARMEL_AGENT_DATA_DIR="/data"
ENV CARMEL_CONTAINERIZED="1"

COPY --from=build /app/packages/server/package.json /app/packages/server/package.json
COPY --from=build /app/packages/server/dist /app/packages/server/dist
COPY --from=build /app/packages/server/drizzle /app/packages/server/drizzle
COPY --from=build /app/packages/server/skills /app/packages/server/skills
# The bundle reads these two from their source paths.
COPY --from=build /app/packages/server/src/generative-ui/frame.html /app/packages/server/src/generative-ui/frame.html
COPY --from=build /app/packages/server/src/knowledge/worker.mjs /app/packages/server/src/knowledge/worker.mjs
COPY --from=build /app/packages/client/dist /app/packages/client/dist
COPY --chmod=644 LICENSE /app/LICENSE

LABEL org.opencontainers.image.source="https://github.com/mudkipme/carmel-agent" \
      org.opencontainers.image.licenses="MIT"

RUN mkdir -p /data && chown node:node /data

# Compose overrides the numeric identity to match the host user.
USER node

EXPOSE 8797
VOLUME ["/data"]

# Start directly: a numeric host UID may have no writable package-manager home.
WORKDIR /app/packages/server
CMD ["node", "dist/index.js"]
