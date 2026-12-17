# A hosted chain's node image (deploy/host-chain.sh): the published release binary, which has the
# passkey wallet built in, not a source build. host-chain.sh verifies the release's build
# provenance before it passes VERSION and the archive's SHA256 here, and this build refuses any
# other bytes. Base images are pinned by digest (scripts/check-pins.sh).
#
# The image also carries Caddy, which deploy/entrypoint.sh runs beside the node only when
# TLS_PROXY=caddy (host-chain.sh sets it): Fly passes port 443 through and Caddy terminates TLS
# with X25519MLKEM768 first (deploy/hosted/Caddyfile, docs/PQ-TRANSPORT.md). It's the official
# linux/amd64 release archive, refused unless it has the SHA-256 below (check-pins.sh holds the
# version and the hash together: bump both, from the release's checksums). The build has that
# Caddy read the Caddyfile (`caddy adapt`: no network, nothing written), so a line this version
# doesn't take stops the image here, not a validator's HTTPS after a deploy.
FROM debian:bookworm-slim@sha256:99c0b25c46d0214d5a2091092e7908907dcaecd6a962cde0ac700acee222b6f3 AS fetch
ARG VERSION
ARG SHA256
ARG CADDY_VERSION=v2.11.9
ARG CADDY_SHA256=5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN test -n "$VERSION" && test -n "$SHA256" \
 && curl -fsSL -o /blockula.tar.gz "https://github.com/jackdishman/blockula/releases/download/$VERSION/blockula-x86_64-unknown-linux-gnu.tar.gz" \
 && echo "$SHA256  /blockula.tar.gz" | sha256sum -c - \
 && mkdir /out && tar -xzf /blockula.tar.gz -C /out \
 && find /out -type f -name blockula -exec install -m 755 {} /blockula \; \
 && /blockula --version
RUN curl -fsSL -o /caddy.tar.gz "https://github.com/caddyserver/caddy/releases/download/$CADDY_VERSION/caddy_${CADDY_VERSION#v}_linux_amd64.tar.gz" \
 && echo "$CADDY_SHA256  /caddy.tar.gz" | sha256sum -c - \
 && mkdir /caddy-out && tar -xzf /caddy.tar.gz -C /caddy-out caddy \
 && install -m 755 /caddy-out/caddy /caddy \
 && /caddy version

FROM debian:bookworm-slim@sha256:99c0b25c46d0214d5a2091092e7908907dcaecd6a962cde0ac700acee222b6f3
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --home /data --shell /usr/sbin/nologin blockula
COPY --from=fetch /blockula /usr/local/bin/blockula
COPY --from=fetch /caddy /usr/local/bin/caddy
COPY deploy/hosted/Caddyfile /etc/caddy/Caddyfile
COPY deploy/hosted/Caddyfile.extra /etc/caddy/Caddyfile.extra
# Stand-ins for what the entrypoint sets at run time (the rest have defaults in the file).
RUN TLS_DOMAIN=build.invalid TLS_ACME_EMAIL=build@build.invalid \
    caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile > /dev/null
COPY deploy/entrypoint.sh /entrypoint.sh
# The entrypoint starts as root only to fix volume ownership, then drops to the `blockula` user.
ENTRYPOINT ["/entrypoint.sh"]
