# The donation service (services/donations) for Fly.io: one machine, its session key and its
# SQLite database on the volume at /data (fly.toml, entrypoint.sh). The build context is the
# repository's root, with Dockerfile.dockerignore beside this file as its ignore file. The base
# image is the one the release builds the wallet in, pinned by digest (deploy/bots/Dockerfile,
# scripts/reproduce-release.sh WALLET_IMAGE). Its Node has `node:sqlite` built in: the service
# has no native dependency.
FROM node:22.21.1-bookworm@sha256:b84d52cd45bfe261096ccbf886955d431b8b9ed01b72eaef588e8886bda09e78 AS build
WORKDIR /src
COPY package.json package-lock.json ./
# npm ci resolves every workspace's manifest; only these two packages' sources are needed.
COPY sdk-ts/package.json sdk-ts/package.json
COPY web/package.json web/package.json
COPY mcp/package.json mcp/package.json
COPY services/blackjack/core/package.json services/blackjack/core/package.json
COPY services/blackjack/dealer/package.json services/blackjack/dealer/package.json
COPY services/blackjack/render/package.json services/blackjack/render/package.json
COPY services/blackjack/xbot/package.json services/blackjack/xbot/package.json
COPY services/donations/package.json services/donations/package.json
# The locked dependencies of the two packages (with TypeScript, to build them); no install scripts run.
RUN npm ci --ignore-scripts --no-audit --no-fund -w @blockula/sdk -w @blockula/donations
COPY sdk-ts/ sdk-ts/
COPY services/donations/ services/donations/
RUN npm run build -w @blockula/sdk && npm run build -w @blockula/donations
# What runs: the manifests, the locked production dependencies and the built JS. No sources, no TypeScript.
RUN rm -rf node_modules \
 && npm ci --omit=dev --ignore-scripts --no-audit --no-fund -w @blockula/sdk -w @blockula/donations \
 && mkdir -p /out/sdk-ts /out/services/donations \
 && cp package.json package-lock.json /out/ \
 && cp -R node_modules /out/node_modules \
 && cp -R sdk-ts/package.json sdk-ts/dist /out/sdk-ts/ \
 && cp -R services/donations/package.json services/donations/dist /out/services/donations/

FROM node:22.21.1-bookworm@sha256:b84d52cd45bfe261096ccbf886955d431b8b9ed01b72eaef588e8886bda09e78
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/ /app/
# The rules (tiers, caps, addresses): public, and changed only by a deploy.
COPY deploy/donations/donations.json /app/donations.json
COPY deploy/donations/entrypoint.sh /entrypoint.sh
# The entrypoint starts as root only to fix the volume's ownership and to move the Base
# endpoints' secret into a file, then drops to `node` and runs the service.
ENTRYPOINT ["/entrypoint.sh"]
