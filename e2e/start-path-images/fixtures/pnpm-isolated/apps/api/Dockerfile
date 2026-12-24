# A per-service image built from the workspace root, pnpm's default isolated layout.
FROM node:22-slim
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor vendor
COPY packages packages
COPY apps/api apps/api
RUN pnpm install --frozen-lockfile --prod --filter "@mono/api..."
USER node
CMD ["node", "apps/api/main.mjs"]
