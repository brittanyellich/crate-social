FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /srv
COPY scripts/crate-hosted/package.json scripts/crate-hosted/package-lock.json scripts/crate-hosted/
RUN npm ci --prefix scripts/crate-hosted --omit=dev --ignore-scripts --no-audit --no-fund
COPY scripts/crate-local/package.json scripts/crate-local/package-lock.json scripts/crate-local/
RUN npm ci --prefix scripts/crate-local --omit=dev --ignore-scripts --no-audit --no-fund
COPY scripts/crate-hosted/*.mjs scripts/crate-hosted/
COPY scripts/crate-hosted/REVISION scripts/crate-hosted/
COPY scripts/crate-hosted/vendor scripts/crate-hosted/vendor
COPY web/crate-local web/crate-local
COPY public public
COPY lexicons lexicons
USER node
ENV PORT=8080 CRATE_LISTEN_HOST=0.0.0.0
EXPOSE 8080
CMD ["node", "scripts/crate-hosted/server.mjs"]
