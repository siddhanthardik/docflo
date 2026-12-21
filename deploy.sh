#!/bin/bash

# Gyrex VPS Deployment Script
# Run this script on your Hostinger VPS after pulling your code.

echo "🚀 Starting Gyrex Deployment..."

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

echo "✅ Deployment Successful!"
echo ""
echo "⚠️ Don't forget to:"
echo "1. Create your .env file on the VPS"
echo "2. Copy nginx.conf.example to /etc/nginx/sites-available/planmyhospital.com"
echo "3. Run: sudo ln -s /etc/nginx/sites-available/planmyhospital.com /etc/nginx/sites-enabled/"
echo "4. Run: sudo nginx -t && sudo systemctl reload nginx"
