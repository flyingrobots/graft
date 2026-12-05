FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS deps

WORKDIR /app

# Git is required by Graft tests and runtime repo inspection. Pin the git minor
# version as well as the base image. Alpine serves only the newest revision of
# each package on a branch, so an exact `=X.Y.Z-rN` pin breaks as soon as a
# patch lands; `~X.Y` keeps git on 2.54.x and still resolves after updates.
RUN apk add --no-cache git~2.54

# Install the package-manager version declared by package.json. Corepack fetches
# over the network here, before project dependencies exist, so keep this retry
# shell-native instead of depending on npm packages.
RUN corepack enable && \
    for attempt in 1 2 3; do \
      corepack prepare pnpm@10.30.0 --activate && break; \
      status=$?; \
      if [ "$attempt" = "3" ]; then exit "$status"; fi; \
      sleep "$((attempt * 2))"; \
    done

# Copy package manifests and install dependencies
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod=false

FROM deps AS source

WORKDIR /app
COPY . .
RUN --network=none sh scripts/strip-copied-git-remotes.sh /app

FROM source AS build

WORKDIR /app
RUN --network=none pnpm build

FROM build AS test

ENV CI=1
ENV NO_COLOR=1

CMD ["pnpm", "exec", "vitest", "run", "--maxWorkers", "2"]

FROM deps AS runtime

WORKDIR /app

COPY bin/ bin/
COPY package.json ./
COPY --from=build /app/dist dist/
RUN pnpm prune --prod

# The project being analyzed is mounted at /workspace
VOLUME /workspace

# Run as non-root to avoid root-owned files on Linux bind mounts.
# node:22-alpine provides the 'node' user (uid 1000).
USER node

# Set working directory to the mounted project
WORKDIR /workspace

# Set NODE_PATH so imports resolve from /app/node_modules even when
# working directory is /workspace (which may have its own node_modules
# from a different platform).
ENV NODE_PATH=/app/node_modules

# MCP stdio transport — no TTY needed
ENTRYPOINT ["node", "/app/bin/graft.js"]
