const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const telegram = require('./telegram.js');

const cloudflaredPath = path.join(__dirname, 'cloudflared.exe');
if (!fs.existsSync(cloudflaredPath)) {
    console.error('ERROR: cloudflared.exe not found!');
    process.exit(1);
}

const configPath = path.join(__dirname, 'config.json');
let pin = '1234';
let pcName = 'My PC';
let port = 5000;

try {
    if (fs.existsSync(configPath)) {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (cfg.pin) pin = cfg.pin;
        if (cfg.pcName) pcName = cfg.pcName;
        if (cfg.port) port = cfg.port;
    }
} catch (e) {}

let urlFound = false;
let activeTunnel = null;

function processOutput(data) {
    const text = data.toString();
    const match = text.match(/https:\/\/([a-zA-Z0-9-]+)\.trycloudflare\.com/);
    if (match && match[1] !== 'api' && !urlFound) {
        urlFound = true;
        const url = match[0];

        try {
            fs.writeFileSync(path.join(__dirname, 'public_url.txt'), url, 'utf8');
        } catch (e) {}

        try {
            telegram.notifyNewLink(url);
        } catch (e) {}

        console.log('\n');
        console.log('╔══════════════════════════════════════════════════════════════════════╗');
        console.log('║           🌍 আপনার গ্লোবাল ইন্টারনেট লিঙ্ক রেডি! 🌍                   ║');
        console.log('╠══════════════════════════════════════════════════════════════════════╣');
        console.log(`║  💻 পিসির নাম : [ ${pcName} ]`);
        console.log(`║  🔑 পিন কোড   : [ ${pin} ]`);
        console.log('║');
        console.log('║  📱 মোবাইল ডেটা (4G/5G) দিয়ে এই লিঙ্কে প্রবেশ করুন:');
        console.log(`║  👉 \x1b[1m\x1b[32m${url}\x1b[0m`);
        console.log('║');
        console.log('║  (এই লিঙ্কটি "public_url.txt" ফাইলে সেভ করা হয়েছে)');
        console.log('╚══════════════════════════════════════════════════════════════════════╝\n');
    }
}

function startTunnel() {
    urlFound = false;
    try {
        fs.unlinkSync(path.join(__dirname, 'public_url.txt'));
    } catch (e) {}
    console.log('[Cloudflare] Connecting to Cloudflare global network...');

    activeTunnel = spawn(cloudflaredPath, ['tunnel', '--protocol', 'http2', '--url', `http://127.0.0.1:${port}`], {
        stdio: ['ignore', 'pipe', 'pipe']
    });

    activeTunnel.stdout.on('data', processOutput);
    activeTunnel.stderr.on('data', processOutput);

    activeTunnel.on('exit', (code) => {
        console.log(`[Cloudflare] Tunnel disconnected (code ${code}). Reconnecting in 3 seconds...`);
        activeTunnel = null;
        setTimeout(startTunnel, 3000);
    });
}

startTunnel();

process.on('uncaughtException', (err) => {
    console.error('[Tunnel Error]', err.message);
});
