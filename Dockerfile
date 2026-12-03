# Scribe Memory MCP server — root image for directory evaluation (Glama)
# and self-hosting. Builds the single-user memory server in server/personal
# and runs it over Streamable HTTP on PORT (default 8080), MCP path /mcp.
#
# Configuration is environment-only. The ENV values in the runtime stage are
# non-production placeholders that let the server boot and answer MCP
# introspection (initialize, tools/list) with no real database attached:
# the Postgres pools connect lazily, tool registration is static, and the
# OAuth stores are in memory. For a real deployment override all of them
# (see server/personal/README.md and src/config.ts).

FROM node:22-slim AS build
WORKDIR /app
COPY server/personal/package.json server/personal/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/personal/tsconfig.json ./
COPY server/personal/src ./src
RUN npm run build

FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY server/personal/package.json server/personal/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=build /app/dist ./dist

ENV PORT=8080 \
    PUBLIC_URL=http://127.0.0.1:8080 \
    AUTH_PASSPHRASE=glama-introspection \
    DATABASE_URL=postgres://scribe:scribe@127.0.0.1:5432/scribe \
    DATABASE_WRITE_URL=postgres://scribe:scribe@127.0.0.1:5432/scribe \
    OAUTH_STATE_FILE=/tmp/oauth-state.json

EXPOSE 8080
CMD ["node", "dist/index.js"]
