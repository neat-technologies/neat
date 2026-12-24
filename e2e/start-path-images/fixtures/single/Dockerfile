# A single CommonJS package.
FROM node:22-slim
WORKDIR /usr/src/app
COPY package*.json ./
COPY vendor vendor
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .
USER node
CMD ["node", "index.js"]
