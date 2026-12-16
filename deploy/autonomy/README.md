# Running Autonomy Phase 0 (shadow) on VM B

Phase 0 holds no keys, loads no credentials, and sends no transactions or posts. It reads the treasury USDC balance on Base (from two endpoints), checks two Blockula nodes and repository files, writes `report.md` and `report.json`, and verifies the hash-chained audit log.

## Option A: systemd timer on Agentgates VM B

One-command install (requires Node 22+ and systemd on VM B):

```bash
curl -fsSL https://raw.githubusercontent.com/jackdishman/blockula/main/deploy/autonomy/install-vm-b.sh | sudo sh
```

Or run the same steps manually:

```bash
sudo useradd --system --home-dir /var/lib/blockula-autonomy --shell /usr/sbin/nologin autonomy
sudo install -d -o autonomy -g autonomy -m 0700 /var/lib/blockula-autonomy /var/lib/blockula-autonomy/out /var/lib/blockula-autonomy/state

git clone https://github.com/jackdishman/blockula.git /opt/blockula
cd /opt/blockula
npm ci --ignore-scripts --no-audit --no-fund -w @blockula/sdk -w @blockula/autonomy
npm run build -w @blockula/sdk
npm run build -w @blockula/autonomy

sudo cp deploy/autonomy/blockula-autonomy-shadow.service /etc/systemd/system/
sudo cp deploy/autonomy/blockula-autonomy-shadow.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now blockula-autonomy-shadow.timer
```

Run one cycle immediately and read the report:

```bash
sudo systemctl start blockula-autonomy-shadow.service
sudo journalctl -u blockula-autonomy-shadow.service -n 30 --no-pager
sudo cat /var/lib/blockula-autonomy/out/report.md
```

When you post a passing draft by hand, record its closer so later drafts end differently:

```bash
sudo -u autonomy node /opt/blockula/services/autonomy/dist/cli.js mark-posted <draft-id> \
  --out /var/lib/blockula-autonomy/out --state /var/lib/blockula-autonomy/state
```

## Option B: Docker container

From the repository root:

```bash
docker build -f deploy/autonomy/Dockerfile -t blockula-autonomy-shadow .
docker run --rm --read-only \
  -v /var/lib/blockula-autonomy:/data \
  blockula-autonomy-shadow
```
