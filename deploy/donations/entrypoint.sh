#!/bin/sh
# Runs the donation service (services/donations) from the volume at /data: its session key, its
# SQLite database and, when the Base endpoints carry API keys, the file that lists them.
#
# The session key is made here, on this machine, the first time it starts, and never leaves it:
# the log then shows its grant code, which holds no secret, for the pool's owner to add it as a
# session key with a limit. Until they do, donations are credited and nothing is sent.
#
# The one secret that comes from outside is BASE_RPCS_JSON (a JSON list of two Base endpoint
# URLs, when they hold API keys): it is written to /data/base-rpcs.json (mode 0600) and unset
# before the service starts. Without it the public endpoints in /app/donations.json are used.
# Nothing here prints a secret.
set -eu
chown node:node /data
umask 077

[ -n "${DONATIONS_RPC:-}" ] || { echo "DONATIONS_RPC isn't set (fly.toml [env])" >&2; exit 1; }
[ -n "${DONATIONS_START_BLOCK:-}" ] || { echo "DONATIONS_START_BLOCK isn't set: the first Base block to read (fly.toml [env])" >&2; exit 1; }

# 1. The Base endpoints' secret, into a file, then out of the environment.
if [ -n "${BASE_RPCS_JSON:-}" ]; then
  printf '%s\n' "$BASE_RPCS_JSON" > /data/base-rpcs.json.new # printf is the shell's own: the text is in no argument list
  chmod 600 /data/base-rpcs.json.new
  chown node:node /data/base-rpcs.json.new
  mv /data/base-rpcs.json.new /data/base-rpcs.json
  echo "wrote /data/base-rpcs.json from its Fly secret (mode 0600)"
fi
unset BASE_RPCS_JSON
if [ -e /data/base-rpcs.json ]; then
  chown node:node /data/base-rpcs.json
  chmod 600 /data/base-rpcs.json
  export DONATIONS_BASE_RPC_FILE=/data/base-rpcs.json
fi

# 2. The settings the volume fixes: the files can't be pointed off it.
export DONATIONS_CONFIG=/app/donations.json
export DONATIONS_DIR=/data
export DONATIONS_KEY_FILE=/data/session-key.json
export DONATIONS_DB=/data/donations.sqlite
export DONATIONS_LISTEN="${DONATIONS_LISTEN:-0.0.0.0:8080}"
export HOME=/home/node
cd /data
for f in /data/session-key.json /data/donations.sqlite /data/donations.sqlite-wal /data/donations.sqlite-shm; do
  [ -e "$f" ] || continue
  chown node:node "$f"
  chmod 600 "$f"
done

# 3. The session key: made on first start (never overwritten), and its grant code shown every start.
setpriv --reuid=node --regid=node --init-groups node /app/services/donations/dist/cli.js key

# 4. The service, as `node`, in this process's place: it is PID 1, so Fly's SIGTERM reaches it
# directly and it stops cleanly (it finishes the round it is in, then exits 0).
echo "starting the donation service on $DONATIONS_RPC"
exec setpriv --reuid=node --regid=node --init-groups node /app/services/donations/dist/cli.js run
