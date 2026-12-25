FROM node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6 AS dependencies
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package*.json ./
COPY server ./server
COPY shared ./shared
COPY docs/RULES.md docs/RULES-original.md ./docs/
COPY scripts/admin.ts scripts/migrate.ts scripts/check-alpaca.ts scripts/backfill-rebuys.ts ./scripts/
# Source files saved with a private mode must still be readable by the runtime user.
RUN chmod -R a+rX server shared docs scripts
USER node
EXPOSE 8100
CMD ["node","server/index.ts"]
