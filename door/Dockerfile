# Test gateway image. Build from the repo root so shared wake-relay modules come along:
#   docker build -f door/Dockerfile -t helmian-door .
FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /srv/helmian-door
COPY door/package.json door/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY door/src ./src
COPY spoke/hands-mcp/src/wake-relay.mjs /srv/spoke/hands-mcp/src/wake-relay.mjs
COPY spoke/hands-mcp/src/shared/wake-protocol.mjs /srv/spoke/hands-mcp/src/shared/wake-protocol.mjs
COPY spoke/hands-mcp/src/shared/protocol.mjs /srv/spoke/hands-mcp/src/shared/protocol.mjs
COPY spoke/src/autonudge/device-identity.mjs /srv/spoke/src/autonudge/device-identity.mjs
USER node
EXPOSE 8098
CMD ["node", "src/index.mjs"]
