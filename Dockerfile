FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs cricket.mjs ai.mjs ./
COPY public/ ./public/
ENV NODE_ENV=production DB_PATH=/var/data/krikbuzz.sqlite
EXPOSE 3000
CMD ["node", "server.mjs"]
