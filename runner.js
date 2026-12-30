// Master Runner: Launches Local Server, Cloudflare Global Tunnel & Telegram Bot
const path = require('path');
const fs = require('fs');

process.on('uncaughtException', (err) => {
    console.error('[Master Runner Error]', err.message);
});

console.log('Starting PC Mobile Remote Controller (All-in-One Engine)...');

// 1. Load .env if present
try {
    const envPath = path.join(__dirname, '.env');
    if (fs.existsSync(envPath)) {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const raw of lines) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            const eq = line.indexOf('=');
            if (eq === -1) continue;
            const key = line.slice(0, eq).trim();
            const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
            if (!(key in process.env)) process.env[key] = val;
        }
    }
} catch {}

// 2. Start Server
require('./server.js');

// 3. Start Permanent Cloudflare Worker Relay (if configured in .env)
setTimeout(() => {
    try {
        const { startRelayClient } = require('./relay-client.js');
        startRelayClient();
    } catch (e) {
        console.error('[Relay Startup Error]', e.message);
    }

    if (!process.env.RELAY_URL || process.env.ENABLE_QUICK_TUNNEL === '1') {
        require('./tunnel.js');
    } else {
        console.log('[Runner] RELAY_URL configured — skipping redundant cloudflared quick tunnel.');
    }

    try {
        const tg = require('./telegram.js');
        tg.startPolling();
    } catch (e) {}
}, 1000);
