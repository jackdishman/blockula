#!/bin/sh
# Idempotent Phase 0 (shadow) installer for Agentgates VM B (Debian/Ubuntu with systemd).
# Holds no keys, loads no credentials, and sends no transaction or post.
#
# Usage (on VM B):
#   sudo sh /opt/blockula/deploy/autonomy/install-vm-b.sh
# or directly:
#   curl -fsSL https://raw.githubusercontent.com/jackdishman/blockula/main/deploy/autonomy/install-vm-b.sh | sudo sh
set -eu

REPO_URL="${BLOCKULA_REPO_URL:-https://github.com/jackdishman/blockula.git}"
INSTALL_DIR="${BLOCKULA_INSTALL_DIR:-/opt/blockula}"
DATA_DIR="${BLOCKULA_DATA_DIR:-/var/lib/blockula-autonomy}"

if [ "$(id -u)" -ne 0 ]; then
  echo "error: run this script with sudo or as root" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "error: node >= 22.13 is required (install Node 22 first)" >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "error: found Node $(node -v); need Node >= 22.13" >&2
  exit 1
fi

# 1. Create unprivileged autonomy user and private state folders.
if ! id -u autonomy >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin autonomy
fi
install -d -o autonomy -g autonomy -m 0700 "$DATA_DIR" "$DATA_DIR/out" "$DATA_DIR/state"

# 2. Clone or fast-forward update the repository.
if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" fetch --prune origin
  git -C "$INSTALL_DIR" checkout main
  git -C "$INSTALL_DIR" pull --ff-only origin main
else
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

# 3. Install locked dependencies (no scripts) and build @blockula/sdk + @blockula/autonomy.
cd "$INSTALL_DIR"
npm ci --ignore-scripts --no-audit --no-fund -w @blockula/sdk -w @blockula/autonomy
npm run build -w @blockula/sdk
npm run build -w @blockula/autonomy
chmod 0755 "$INSTALL_DIR/deploy/autonomy/run-shadow.sh"

# 4. Install and enable the 6-hour systemd timer.
cp "$INSTALL_DIR/deploy/autonomy/blockula-autonomy-shadow.service" /etc/systemd/system/
cp "$INSTALL_DIR/deploy/autonomy/blockula-autonomy-shadow.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now blockula-autonomy-shadow.timer

# 5. Run one shadow cycle immediately and show the report path + summary.
systemctl start blockula-autonomy-shadow.service
echo ""
echo "Phase 0 shadow installed and verified on $(hostname)."
echo "Timer status:"
systemctl status blockula-autonomy-shadow.timer --no-pager -l | head -n 12 || true
echo ""
echo "Latest report ($DATA_DIR/out/report.md):"
head -n 45 "$DATA_DIR/out/report.md" || true
