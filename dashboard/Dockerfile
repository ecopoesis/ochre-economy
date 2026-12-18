FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
COPY web ./web
COPY dashboards ./dashboards

# A named volume mounted here inherits this ownership the first time it is created.
RUN mkdir /cache /data && chown node:node /cache /data

ENV PORT=8000 CACHE_DIR=/cache DATA_DIR=/data
USER node
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8000/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "src/main.ts"]
