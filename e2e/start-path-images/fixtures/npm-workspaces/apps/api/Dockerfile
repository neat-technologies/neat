# A per-service image built from the npm workspace root; npm hoists to the root.
FROM node:22-slim
WORKDIR /app
COPY . .
RUN npm ci --omit=dev --no-audit --no-fund
USER node
CMD ["node", "apps/api/server.js"]
