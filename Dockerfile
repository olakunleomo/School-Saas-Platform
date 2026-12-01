FROM node:24-slim

WORKDIR /app

COPY package.json server.js backup.js ./
COPY lib ./lib
COPY public ./public

RUN mkdir -p /data

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/data
ENV TRUST_PROXY=1

EXPOSE 3000

CMD ["node", "server.js"]
