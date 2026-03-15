#!/usr/bin/env bash
# ClewMind — One Command Setup

set -e

echo "🧠 ClewMind Setup"
echo "=================="
echo ""

# ── Node.js ────────────────────────────────────────────────────────────────────

if ! command -v node &>/dev/null; then
  echo "❌ Node.js not found. Install Node.js 20+ first."
  echo "   https://nodejs.org  or  nvm install 20"
  exit 1
fi

NODE_VERSION=$(node -v | cut -d'v' -f2 | cut -d'.' -f1)
if [ "$NODE_VERSION" -lt 20 ]; then
  echo "❌ Node.js 20+ required. You have $(node -v)"
  echo "   Upgrade via: nvm install 20"
  exit 1
fi
echo "✅ Node.js $(node -v)"

# ── edge-tts (optional — enables voice responses) ─────────────────────────────

if command -v edge-tts &>/dev/null; then
  echo "✅ edge-tts installed (voice support enabled)"
else
  echo "⚠️  edge-tts not found. Installing..."
  pip install edge-tts 2>/dev/null \
    || pip3 install edge-tts 2>/dev/null \
    || {
      echo "⚠️  Could not install edge-tts. Voice responses will be disabled."
      echo "   Install manually: pip install edge-tts"
    }
  if command -v edge-tts &>/dev/null; then
    echo "✅ edge-tts installed successfully"
  fi
fi

# ── npm dependencies ───────────────────────────────────────────────────────────

echo ""
echo "📦 Installing dependencies..."
npm install

# ── .env file ─────────────────────────────────────────────────────────────────

echo ""
if [ ! -f .env ]; then
  cp .env.example .env
  echo "📝 Created .env file. Please add your API keys:"
  echo ""
  echo "   GROQ_API_KEY=       ← required  (free at https://console.groq.com)"
  echo "   DISCORD_BOT_TOKEN=  ← optional, for Discord channel"
  echo "   WHATSAPP_SESSION_NAME=clewmind  ← optional, for WhatsApp channel"
  echo ""
  echo "   Edit .env then run: npm run dev"
else
  echo "✅ .env file exists"
fi

# ── Data directory ─────────────────────────────────────────────────────────────

mkdir -p data
echo "✅ data/ directory ready"

# ── TypeScript check ───────────────────────────────────────────────────────────

echo ""
echo "🔍 Checking TypeScript..."
npm run lint
echo "✅ TypeScript OK"

# ── Done ──────────────────────────────────────────────────────────────────────

echo ""
echo "🚀 Setup complete! Next steps:"
echo "   1. Add your GROQ_API_KEY to .env"
echo "   2. Run: npm run dev"
echo "   3. Open http://localhost:3000"
echo ""
