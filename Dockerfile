# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder
WORKDIR /build
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci --no-audit --no-fund --ignore-scripts && npm run build

FROM node:22-alpine AS runtime
LABEL org.opencontainers.image.title="LLMFork MCP Server" \
      org.opencontainers.image.description="Official Model Context Protocol (MCP) stdio server for LLMFork" \
      org.opencontainers.image.source="https://github.com/llmfork/llmfork-mcp" \
      org.opencontainers.image.url="https://llmfork.com" \
      org.opencontainers.image.vendor="LLMFork" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node package.json README.md LICENSE ./
COPY --chown=node:node --from=builder /build/dist ./dist

USER node
ENTRYPOINT ["node", "dist/cli.js"]
