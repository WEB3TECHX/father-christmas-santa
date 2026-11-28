FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --chown=node:node . .
RUN mkdir -p /var/lib/santa \
  && chown node:node /var/lib/santa

ENV NODE_ENV=production
ENV PORT=3000
ENV SANTA_DB_PATH=/var/lib/santa/santa.db

USER node
EXPOSE 3000

CMD ["npm", "start"]
