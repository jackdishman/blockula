# Autonomous Blockula Phase 0 (shadow) runner image for Agentgates VM B.
# Build context is the repository root, with Dockerfile.dockerignore beside this file.
# Holds no keys, no credentials, and sends no transaction or post.
FROM node:22.21.1-bookworm@sha256:b84d52cd45bfe261096ccbf886955d431b8b9ed01b72eaef588e8886bda09e78 AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY sdk-ts/package.json sdk-ts/package.json
COPY web/package.json web/package.json
COPY mcp/package.json mcp/package.json
COPY services/blackjack/core/package.json services/blackjack/core/package.json
COPY services/blackjack/dealer/package.json services/blackjack/dealer/package.json
COPY services/blackjack/render/package.json services/blackjack/render/package.json
COPY services/blackjack/xbot/package.json services/blackjack/xbot/package.json
COPY services/donations/package.json services/donations/package.json
COPY services/autonomy/package.json services/autonomy/package.json
RUN npm ci --ignore-scripts --no-audit --no-fund -w @blockula/sdk -w @blockula/autonomy
COPY sdk-ts/ sdk-ts/
COPY services/autonomy/ services/autonomy/
RUN npm run build -w @blockula/sdk && npm run build -w @blockula/autonomy
RUN rm -rf node_modules \
 && npm ci --omit=dev --ignore-scripts --no-audit --no-fund -w @blockula/sdk -w @blockula/autonomy \
 && mkdir -p /out/sdk-ts /out/services/autonomy /out/docs \
 && cp package.json package-lock.json /out/ \
 && cp -R node_modules /out/node_modules \
 && cp -R sdk-ts/package.json sdk-ts/dist /out/sdk-ts/ \
 && cp -R services/autonomy/package.json services/autonomy/dist services/autonomy/config /out/services/autonomy/

FROM node:22.21.1-bookworm@sha256:b84d52cd45bfe261096ccbf886955d431b8b9ed01b72eaef588e8886bda09e78
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/ /app/
# Repository files the fact pack and fact check read (read-only).
COPY CHANGELOG.md /app/CHANGELOG.md
COPY docs/BECOME-A-VALIDATOR.md /app/docs/BECOME-A-VALIDATOR.md
COPY docs/REFERENCE.md /app/docs/REFERENCE.md
COPY docs/PLAYGROUND.md /app/docs/PLAYGROUND.md
COPY docs/RUN-A-NODE.md /app/docs/RUN-A-NODE.md
COPY deploy/autonomy/run-shadow.sh /app/run-shadow.sh
RUN chmod 0755 /app/run-shadow.sh
USER node
ENTRYPOINT ["/app/run-shadow.sh"]
