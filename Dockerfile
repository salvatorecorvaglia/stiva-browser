FROM node:24-alpine AS dependencies
WORKDIR /app
RUN npm install --global pnpm@12.23.0
RUN apk add --no-cache python3 make g++
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM dependencies AS build
COPY tsconfig*.json vite.config.ts ./
COPY server ./server
COPY shared ./shared
COPY web ./web
COPY resources ./resources
COPY tests ./tests
COPY playwright.config.ts ./
RUN pnpm typecheck && pnpm build
RUN pnpm prune --prod

# Build a shell-free runtime with the Alpine package metadata for scanning.
FROM node:24-alpine AS runtime-files
RUN mkdir -p /rootfs/etc/apk /rootfs/data /rootfs/opt /rootfs/tmp /rootfs/home/node \
    && cp -r /etc/apk/keys /etc/apk/repositories /rootfs/etc/apk/ \
    && apk --root /rootfs --initdb add --no-cache --no-scripts libatomic libstdc++ "zlib>=1.4-r0" ca-certificates-bundle \
    && cp /etc/passwd /etc/group /etc/alpine-release /etc/os-release /rootfs/etc/ \
    && chmod 1777 /rootfs/tmp \
    && chown node:node /rootfs/data /rootfs/home/node

FROM scratch AS runtime
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data PATH=/usr/local/bin
COPY --from=runtime-files /rootfs/ /
COPY --from=runtime-files /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/server/index.js"]
