FROM node:22-alpine

LABEL org.opencontainers.image.title="gmv-chargeback-dispute-mcp" \
      org.opencontainers.image.description="Offline, zero-network MIT MCP server with 6 deterministic chargeback & dispute ops tools (evidence scoring, reason-code playbooks, BigInt VAMP/ECP risk, friendly-fraud CE 3.0 triage, zero-fabrication narratives & fight ROI)" \
      org.opencontainers.image.url="https://gmv.dev/tools/gmv-chargeback-dispute-mcp" \
      org.opencontainers.image.source="https://github.com/gmvdotdev/chargeback-dispute-mcp" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="1.0.0" \
      io.modelcontextprotocol.server.name="dev.gmv/chargeback-dispute-mcp"

ENV NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY src ./src
COPY bin ./bin

USER node

ENTRYPOINT ["node", "/app/bin/chargeback-dispute-mcp.mjs"]
