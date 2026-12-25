FROM node:24-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY migrations ./migrations
COPY src ./src

RUN mkdir -p storage/app/private/bukti-pembayaran \
    && chown -R node:node /app

USER node

ENV NODE_ENV=production \
    PORT=8000 \
    NODE_OPTIONS="--max-old-space-size=192"

EXPOSE 8000

CMD ["node", "src/server.js"]
