# ---- build the website and dashboard ----
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY build.mjs site.config.json ./
COPY src ./src
COPY deploy ./deploy
COPY web ./web
COPY scripts ./scripts
RUN npm run build

# ---- runtime ----
FROM node:22-alpine
RUN apk add --no-cache su-exec
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/app/data
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server ./server
COPY scripts ./scripts
COPY --from=build /app/web/dist ./web/dist
COPY --from=build /app/dist_bundle ./dist_bundle
COPY docker/entrypoint.sh /usr/local/bin/wabridge-entrypoint
RUN tr -d '\r' < /usr/local/bin/wabridge-entrypoint > /tmp/ep && mv /tmp/ep /usr/local/bin/wabridge-entrypoint \
    && chmod 755 /usr/local/bin/wabridge-entrypoint && mkdir -p /app/data && chown -R node:node /app/data
# Starts as root only to fix the data folder's owner, then runs the app as "node" (see the script).
ENTRYPOINT ["wabridge-entrypoint"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- "http://127.0.0.1:${PORT:-8080}/healthz" || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
