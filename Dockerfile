FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=4021
# Install from the lockfile. tsx is required to execute the current TypeScript entry.
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY skills ./skills
COPY public ./public
RUN node --import tsx -e "import('./src/server.ts').then(() => console.log('ReplayPay Linux imports OK'))"
# Secrets are injected at runtime; never COPY .env or existing SQLite state.
RUN mkdir -p /app/data && chown -R node:node /app
USER node
EXPOSE 4021
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:4021/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "src/container-entry.ts"]
