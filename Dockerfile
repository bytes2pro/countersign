FROM node:24-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile
COPY --from=build /app/dist ./dist
COPY src ./src
COPY assets ./assets
COPY results ./results
COPY tsconfig.json ./
# Sessions are kept here. Mount a volume on it to keep them across containers.
RUN mkdir data && chown node:node data
USER node
EXPOSE 8787
CMD ["node", "--import", "tsx", "src/server/main.ts"]
