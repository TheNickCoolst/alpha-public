# Alpha's server for an always-on host (Railway). The Mac joins via `npm run bridge`.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
ENV ALPHA_DATA_DIR=/data ALPHA_LOCAL_BRIDGE=0 NODE_OPTIONS=--disable-warning=ExperimentalWarning
EXPOSE 8787
CMD ["node", "src/main.ts"]
