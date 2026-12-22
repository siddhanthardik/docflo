#!/bin/bash
set -euo pipefail

# Gyrex VPS Deployment Script
# Run this script on your Hostinger VPS after pulling your code.

echo "🚀 Starting Gyrex Deployment..."

# 0. Pre-deployment safety backup of existing WhatsApp sessions (never deletes auth_info/)
if [ -d "./auth_info" ]; then
  BACKUP_DIR="./backups"
  mkdir -p "$BACKUP_DIR"
  TS=$(date -u +%Y%m%dT%H%M%SZ)
  echo "💾 Backing up auth_info/ to ${BACKUP_DIR}/auth_info_predeploy_${TS}.tar.gz..."
  tar -czf "${BACKUP_DIR}/auth_info_predeploy_${TS}.tar.gz" ./auth_info
  chmod 600 "${BACKUP_DIR}/auth_info_predeploy_${TS}.tar.gz"
fi

# 1. Install Dependencies
echo "📦 Installing Node modules..."
npm install

# 2. Generate Prisma Client
echo "🗄️ Generating Prisma Client..."
npx prisma generate

# 3. Build the Next.js Application
echo "🏗️ Building the Next.js App for Production..."
npm run build

# 4. Stop-then-Start with PM2 (NEVER use pm2 reload — overlapping workers cause Baileys 440 socket conflicts!)
echo "🔄 Performing single-owner stop-then-start for PM2 process 'docflo' on port 5008..."
if pm2 describe docflo >/dev/null 2>&1; then
  pm2 stop docflo
  pm2 delete docflo
fi
pm2 start ecosystem.config.cjs --only docflo
pm2 save

echo "✅ Deployment Started! Running post-start single-owner health checks..."
sleep 6
pm2 jlist | node -e '
const d = JSON.parse(require("fs").readFileSync(0, "utf8")).filter(p => p.name === "docflo");
if (d.length !== 1 || d[0].pm2_env?.exec_mode !== "fork_mode" || d[0].pm2_env?.status !== "online") {
  console.error("❌ PM2 single-owner fork_mode check FAILED:", JSON.stringify(d.map(p => ({ name: p.name, mode: p.pm2_env?.exec_mode, status: p.pm2_env?.status }))));
  process.exit(1);
}
console.log("✅ PM2 docflo verified online in single-owner fork_mode on port", d[0].pm2_env?.PORT || d[0].pm2_env?.env?.PORT);
'

# Bounded readiness check (up to 5 attempts x 2s after initial 6s warm-up)
HTTP_CODE="000"
for attempt in 1 2 3 4 5; do
  HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:5008/api/whatsapp/status || echo "000")
  if [ "$HTTP_CODE" = "401" ] || [ "$HTTP_CODE" = "200" ]; then
    break
  fi
  sleep 2
done
echo "ℹ️ Local /api/whatsapp/status unauthenticated probe HTTP code: ${HTTP_CODE} (expected 401)"
if [ "$HTTP_CODE" != "401" ] && [ "$HTTP_CODE" != "200" ]; then
  echo "❌ Readiness check failed: expected HTTP 401/200 from http://127.0.0.1:5008/api/whatsapp/status, got ${HTTP_CODE}"
  exit 1
fi
echo ""
echo "ℹ️ Production reverse proxy reminder:"
echo "  - Caddy (/etc/caddy/Caddyfile) proxies gyrex.in and *.gyrex.in to 127.0.0.1:5008."
echo "  - Never run pm2 reload or cluster_mode for docflo."
