FROM node:24-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY migrations ./migrations
COPY src ./src
RUN mkdir -p /app/storage/uploads/produk && chown -R node:node /app/storage

USER node

EXPOSE 8081

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=192"

CMD ["node", "src/server.js"]
