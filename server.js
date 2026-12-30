const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { createWebSocketServer } = require('./ws_server.js');

// 1. Config Loader / Saver
const CONFIG_FILE = path.join(__dirname, 'config.json');

function loadConfig() {
    const defaults = {
        pcName: os.hostname() || 'My PC',
        pin: '1234',
        port: 5000
    };
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
            const data = JSON.parse(raw);
            return Object.assign(defaults, data);
        }
    } catch (e) {
        console.error('Error reading config.json, using defaults:', e.message);
    }
    saveConfig(defaults);
    return defaults;
}

function saveConfig(cfg) {
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
    } catch (e) {
        console.error('Error saving config.json:', e.message);
    }
}

let config = loadConfig();
const PORT = process.env.PORT || config.port || 5000;

// 2. Start the native C# Win32 Bridge process
const controllerExe = path.join(__dirname, 'controller.exe');
const engineExe = path.join(__dirname, 'engine.exe');
const bridgeExe = path.join(__dirname, 'bridge.exe');
let bridgePath = controllerExe;
if (!fs.existsSync(bridgePath)) bridgePath = engineExe;
if (!fs.existsSync(bridgePath)) bridgePath = bridgeExe;

if (!fs.existsSync(bridgePath)) {
    console.error('ERROR: engine.exe / bridge.exe not found! Please compile bridge.cs first.');
    process.exit(1);
}

let bridge = null;
let bridgeReady = false;
let stdoutBuffer = '';
let debugStats = {
    bridgePid: null,
    bridgePath,
    bridgeExits: 0,
    lastBridgeErr: null,
    lastInputCmd: null,
    lastInputAt: null,
    inputCount: 0,
    screenshotCount: 0
};

// Active authenticated WS clients (local WS + relay sessions)
const authenticatedClients = new Set();
const relayBinaryListeners = new Set();
const screenWaiters = [];
const authAlertListeners = new Set();

// PIN brute-force rate limiter (per remote address)
const authAttempts = new Map();
const MAX_AUTH_ATTEMPTS = 5;
const AUTH_LOCK_MS = 30000;

// Real-time CPU usage sampler
let prevCpuInfo = os.cpus();
function getCpuUsagePct() {
    const cur = os.cpus();
    let idleDiff = 0;
    let totalDiff = 0;
    for (let i = 0; i < cur.length; i++) {
        const prev = prevCpuInfo[i] ? prevCpuInfo[i].times : cur[i].times;
        const curr = cur[i].times;
        const prevTotal = prev.user + prev.nice + prev.sys + prev.idle + prev.irq;
        const currTotal = curr.user + curr.nice + curr.sys + curr.idle + curr.irq;
        idleDiff += (curr.idle - prev.idle);
        totalDiff += (currTotal - prevTotal);
    }
    prevCpuInfo = cur;
    if (totalDiff <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100)));
}

function getSystemStats() {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    return {
        type: 'sys_stats',
        cpu: getCpuUsagePct(),
        memUsedPct: Math.round((usedMem / totalMem) * 100),
        memUsedGb: (usedMem / (1024 ** 3)).toFixed(1),
        memTotalGb: (totalMem / (1024 ** 3)).toFixed(1),
        uptimeMin: Math.floor(os.uptime() / 60)
    };
}

// Broadcast live PC stats every 3 seconds when a client is connected
setInterval(() => {
    if (authenticatedClients.size === 0) return;
    const payload = JSON.stringify(getSystemStats());
    for (const client of authenticatedClients) {
        if (client.socket && (client.socket.destroyed || client.socket.writableLength >= 131072)) continue;
        client.send(payload);
    }
}, 3000);

function startBridge() {
    bridgeReady = false;
    stdoutBuffer = '';
    const bridgeEnv = Object.assign({}, process.env, {
        PC_REMOTE_ALLOW_CMD: config.allowCmd === true ? '1' : '0'
    });
    bridge = spawn(bridgePath, [], {
        stdio: ['pipe', 'pipe', 'inherit'],
        env: bridgeEnv
    });
    debugStats.bridgePid = bridge.pid;

    bridge.stdout.on('data', (chunk) => {
        stdoutBuffer += chunk.toString();
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop();

        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            try {
                const data = JSON.parse(line);
                if (data.status === 'ready') {
                    bridgeReady = true;
                    continue;
                }

                // If sys_info, inject our custom pcName
                if (data.type === 'sys_info') {
                    data.host = config.pcName || data.host;
                    const modifiedLine = JSON.stringify(data);
                    for (const client of authenticatedClients) {
                        client.send(modifiedLine);
                    }
                    continue;
                }

                if (data.error) {
                    debugStats.lastBridgeErr = data.error;
                }

                // Binary WebSocket + Latest-Frame-Only for ultra-low latency screen streaming
                if (data.type === 'screen' && data.data) {
                    debugStats.screenshotCount++;
                    const jpegBuf = Buffer.from(data.data, 'base64');
                    while (screenWaiters.length > 0) {
                        const resolve = screenWaiters.shift();
                        try { resolve(jpegBuf); } catch {}
                    }
                    for (const client of authenticatedClients) {
                        if (client.socket && client.socket.destroyed) continue;
                        // Drop stale frame if socket still has pending bytes (prevents bufferbloat / 2s lag)
                        if (client.socket && client.socket.writableLength > 131072) {
                            if (client.socket.writableLength < 262144) {
                                client.send(JSON.stringify({ type: 'frame_skip' }));
                            }
                            continue;
                        }
                        client.send(jpegBuf);
                    }
                    for (const sendBin of relayBinaryListeners) {
                        sendBin(jpegBuf);
                    }
                    continue;
                }

                // Handle other responses
                for (const client of authenticatedClients) {
                    client.send(line);
                }
            } catch (e) {
                console.error('Error parsing bridge line:', e.message);
            }
        }
    });

    bridge.on('exit', (code) => {
        console.log(`[Bridge] Exited with code ${code}. Restarting bridge in 2 seconds...`);
        debugStats.bridgeExits++;
        debugStats.bridgePid = null;
        bridgeReady = false;
        bridge = null;
        setTimeout(startBridge, 2000);
    });
}

startBridge();

process.on('uncaughtException', (err) => {
    console.error('[Server Uncaught Error]', err.message);
});

// Helper to send command to bridge
function sendToBridge(cmdObj) {
    if (!bridge || !bridgeReady || !bridge.stdin || bridge.stdin.destroyed) return;
    if (cmdObj && cmdObj.type !== 'screenshot') {
        debugStats.inputCount++;
        debugStats.lastInputCmd = cmdObj;
        debugStats.lastInputAt = new Date().toISOString();
    }
    bridge.stdin.write(JSON.stringify(cmdObj) + '\n');
}

// 3. MIME types for static files
const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

// 4. HTTP Server
const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
    let reqPath = parsedUrl.pathname;
    if (reqPath === '/debug') {
        const remoteAddr = (req.socket && req.socket.remoteAddress) || '';
        const isProxied = Boolean(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']);
        const isLocal = !isProxied && (remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1');
        const providedPin = parsedUrl.searchParams.get('pin') || req.headers['x-pin'] || '';
        if (!isLocal && providedPin !== String(config.pin)) {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            res.end('Forbidden');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify({
            bridgeReady,
            authedClients: authenticatedClients.size,
            ...debugStats
        }, null, 2));
        return;
    }
    if (reqPath === '/' || reqPath === '') reqPath = '/index.html';

    const filePath = path.join(__dirname, 'public', reqPath);

    if (!filePath.startsWith(path.join(__dirname, 'public'))) {
        res.writeHead(403);
        res.end('Access Denied');
        return;
    }

    fs.readFile(filePath, (err, data) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('File Not Found');
            return;
        }

        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': 'no-cache'
        });
        res.end(data);
    });
});

// Shared session handler (used by both local WS and Cloudflare Worker Relay)
function attachClientSession(client, remoteKey = 'unknown') {
    let clientAuthed = false;
    const pendingUploads = new Map();

    const onMessage = (message) => {
        try {
            const data = typeof message === 'string' ? JSON.parse(message) : message;

            // Authentication with brute-force rate limiting
            if (data.type === 'auth') {
                const rec = authAttempts.get(remoteKey) || { count: 0, lockedUntil: 0 };
                if (Date.now() < rec.lockedUntil) {
                    const secLeft = Math.ceil((rec.lockedUntil - Date.now()) / 1000);
                    client.send(JSON.stringify({
                        status: 'auth_fail',
                        msg: `অনেকবার ভুল পিন! ${secLeft} সেকেন্ড পর আবার চেষ্টা করুন।`
                    }));
                    return;
                }

                if (data.pin === String(config.pin)) {
                    authAttempts.delete(remoteKey);
                    clientAuthed = true;
                    authenticatedClients.add(client);
                    client.send(JSON.stringify({
                        status: 'auth_ok',
                        pcName: config.pcName
                    }));
                    client.send(JSON.stringify(getSystemStats()));
                    console.log(`[Connect] Mobile client authenticated for '${config.pcName}'!`);
                } else {
                    rec.count += 1;
                    if (rec.count >= 3) {
                        for (const cb of authAlertListeners) {
                            try { cb(remoteKey, rec.count); } catch {}
                        }
                    }
                    if (rec.count >= MAX_AUTH_ATTEMPTS) {
                        rec.lockedUntil = Date.now() + AUTH_LOCK_MS;
                        rec.count = 0;
                    }
                    authAttempts.set(remoteKey, rec);
                    client.send(JSON.stringify({
                        status: 'auth_fail',
                        msg: 'ভুল পিন কোড! পুনরায় চেষ্টা করুন।'
                    }));
                }
                return;
            }

            if (!clientAuthed) {
                client.send(JSON.stringify({ status: 'auth_required' }));
                return;
            }

            if (data.type === 'ping') {
                client.send(JSON.stringify({ status: 'pong' }));
                return;
            }

            if (data.type === 'get_stats') {
                client.send(JSON.stringify(getSystemStats()));
                return;
            }

            if (data.type === 'clipboard_set') {
                const text = String(data.text || '');
                if (text.length > 0 && text.length <= 20000) {
                    try {
                        const clipProc = spawn('clip', [], { stdio: ['pipe', 'ignore', 'ignore'] });
                        clipProc.stdin.write(text);
                        clipProc.stdin.end();
                        clipProc.on('close', () => {
                            client.send(JSON.stringify({ status: 'clipboard_ok', msg: 'পিসি ক্লিপবোর্ডে কপি হয়েছে!' }));
                        });
                    } catch (e) {
                        client.send(JSON.stringify({ status: 'clipboard_ok', msg: 'ক্লিপবোর্ড কপি ব্যর্থ হয়েছে!' }));
                    }
                }
                return;
            }

            if (data.type === 'clipboard_get') {
                try {
                    const ps = spawn('powershell', [
                        '-NoProfile',
                        '-Command',
                        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw'
                    ], { stdio: ['ignore', 'pipe', 'ignore'] });
                    let out = '';
                    ps.stdout.on('data', (c) => {
                        if (out.length < 20000) out += c.toString('utf8');
                    });
                    ps.on('close', () => {
                        client.send(JSON.stringify({ status: 'clipboard_data', text: out.slice(0, 20000) }));
                    });
                    ps.on('error', () => {
                        client.send(JSON.stringify({ status: 'clipboard_data', text: '' }));
                    });
                } catch (e) {
                    client.send(JSON.stringify({ status: 'clipboard_data', text: '' }));
                }
                return;
            }

            // Two-Way File Sharing (Safe Downloads/PCRemote & Downloads listing, chunked for >256KB)
            if (data.type === 'file_upload_chunk') {
                const id = String(data.id || '');
                const safeName = path.basename(String(data.name || 'file.bin')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
                const index = Number(data.index);
                const total = Number(data.total);
                const chunkData = String(data.data || '');
                if (!id || !safeName || !Number.isInteger(index) || !Number.isInteger(total) || total < 1 || total > 40 || index < 0 || index >= total) {
                    client.send(JSON.stringify({ type: 'file_status', ok: false, msg: 'ফাইল আপলোড ডেটা সঠিক নয়' }));
                    return;
                }
                let entry = pendingUploads.get(id);
                if (!entry) {
                    entry = { name: safeName, total, chunks: new Array(total), received: 0, totalLen: 0 };
                    pendingUploads.set(id, entry);
                }
                if (entry.totalLen + chunkData.length > 8 * 1024 * 1024) {
                    pendingUploads.delete(id);
                    client.send(JSON.stringify({ type: 'file_status', ok: false, msg: 'ফাইলটি ৫MB-এর বেশি হতে পারবে না' }));
                    return;
                }
                if (entry.chunks[index] === undefined) {
                    entry.chunks[index] = chunkData;
                    entry.received++;
                    entry.totalLen += chunkData.length;
                }
                if (entry.received === entry.total) {
                    pendingUploads.delete(id);
                    try {
                        const destDir = path.join(os.homedir(), 'Downloads', 'PCRemote');
                        fs.mkdirSync(destDir, { recursive: true });
                        const destPath = path.join(destDir, entry.name);
                        const fullB64 = entry.chunks.join('');
                        fs.writeFileSync(destPath, Buffer.from(fullB64, 'base64'));
                        client.send(JSON.stringify({ type: 'file_status', ok: true, msg: `সেভ হয়েছে: Downloads\\PCRemote\\${entry.name}` }));
                    } catch (e) {
                        client.send(JSON.stringify({ type: 'file_status', ok: false, msg: 'ফাইল সেভ করা যায়নি' }));
                    }
                }
                return;
            }

            if (data.type === 'file_upload') {
                const safeName = path.basename(String(data.name || 'file.bin')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
                const b64 = String(data.data || '');
                if (!safeName || !b64 || b64.length > 8 * 1024 * 1024) {
                    client.send(JSON.stringify({ type: 'file_status', ok: false, msg: 'ফাইলটি ৫MB-এর বেশি হতে পারবে না' }));
                    return;
                }
                try {
                    const destDir = path.join(os.homedir(), 'Downloads', 'PCRemote');
                    fs.mkdirSync(destDir, { recursive: true });
                    const destPath = path.join(destDir, safeName);
                    fs.writeFileSync(destPath, Buffer.from(b64, 'base64'));
                    client.send(JSON.stringify({ type: 'file_status', ok: true, msg: `সেভ হয়েছে: Downloads\\PCRemote\\${safeName}` }));
                } catch (e) {
                    client.send(JSON.stringify({ type: 'file_status', ok: false, msg: 'ফাইল সেভ করা যায়নি' }));
                }
                return;
            }

            if (data.type === 'file_list') {
                try {
                    const dlDir = path.join(os.homedir(), 'Downloads');
                    const entries = fs.readdirSync(dlDir, { withFileTypes: true });
                    const files = [];
                    for (const ent of entries) {
                        if (!ent.isFile()) continue;
                        const full = path.join(dlDir, ent.name);
                        const st = fs.statSync(full);
                        if (st.size <= 5 * 1024 * 1024) {
                            files.push({ name: ent.name, size: st.size, mtime: st.mtimeMs });
                        }
                    }
                    files.sort((a, b) => b.mtime - a.mtime);
                    client.send(JSON.stringify({ type: 'file_list_res', files: files.slice(0, 15) }));
                } catch (e) {
                    client.send(JSON.stringify({ type: 'file_list_res', files: [] }));
                }
                return;
            }

            if (data.type === 'file_download') {
                const safeName = path.basename(String(data.name || ''));
                if (!safeName) return;
                try {
                    const dlDir = path.join(os.homedir(), 'Downloads');
                    const target = path.join(dlDir, safeName);
                    if (!target.startsWith(dlDir) || !fs.existsSync(target)) {
                        client.send(JSON.stringify({ type: 'file_status', ok: false, msg: 'ফাইলটি পাওয়া যায়নি' }));
                        return;
                    }
                    const buf = fs.readFileSync(target);
                    if (buf.length > 5 * 1024 * 1024) {
                        client.send(JSON.stringify({ type: 'file_status', ok: false, msg: 'ফাইলটি ৫MB-এর বেশি' }));
                        return;
                    }
                    const b64 = buf.toString('base64');
                    const CHUNK_SIZE = 262144;
                    if (b64.length <= CHUNK_SIZE) {
                        client.send(JSON.stringify({ type: 'file_data', name: safeName, data: b64 }));
                    } else {
                        const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                        const total = Math.ceil(b64.length / CHUNK_SIZE);
                        for (let i = 0; i < total; i++) {
                            const slice = b64.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
                            client.send(JSON.stringify({
                                type: 'file_data_chunk',
                                id,
                                name: safeName,
                                index: i,
                                total,
                                data: slice
                            }));
                        }
                    }
                } catch (e) {
                    client.send(JSON.stringify({ type: 'file_status', ok: false, msg: 'ডাউনলোড ব্যর্থ হয়েছে' }));
                }
                return;
            }

            if (data.type === 'change_pin') {
                if (data.oldPin !== String(config.pin)) {
                    client.send(JSON.stringify({
                        status: 'pin_error',
                        msg: 'বর্তমান পিনটি সঠিক নয়!'
                    }));
                    return;
                }
                const newPin = String(data.newPin).trim();
                if (!newPin || newPin.length < 4) {
                    client.send(JSON.stringify({
                        status: 'pin_error',
                        msg: 'নতুন পিন কোড কমপক্ষে ৪ ডিজিটের হতে হবে!'
                    }));
                    return;
                }
                config.pin = newPin;
                saveConfig(config);
                console.log(`[PIN Changed] New PIN is now: ${newPin}`);
                client.send(JSON.stringify({
                    status: 'pin_success',
                    msg: `পিন সফলভাবে পরিবর্তন করা হয়েছে! নতুন পিন: ${newPin}`
                }));
                return;
            }

            if (data.type === 'change_name') {
                const newName = String(data.newName).trim();
                if (newName) {
                    config.pcName = newName;
                    saveConfig(config);
                    console.log(`[PC Name Changed] Name is now: ${newName}`);
                    client.send(JSON.stringify({
                        status: 'name_success',
                        pcName: config.pcName
                    }));
                    sendToBridge({ type: 'sys_info' });
                }
                return;
            }

            if (data.type === 'cmd' && config.allowCmd !== true) {
                client.send(JSON.stringify({ error: 'Command execution is disabled' }));
                return;
            }

            sendToBridge(data);
        } catch (e) {
            console.error('WS Error processing message:', e.message);
        }
    };

    const onClose = () => {
        pendingUploads.clear();
        authenticatedClients.delete(client);
    };

    return { onMessage, onClose, isAuthed: () => clientAuthed };
}

// 5. WebSocket Server
createWebSocketServer(server, (client, req) => {
    const remoteKey = (req && req.headers && req.headers['cf-connecting-ip']) ||
                      (req && req.socket && req.socket.remoteAddress) ||
                      'unknown';
    const session = attachClientSession(client, remoteKey);
    client.onMessage = session.onMessage;
    client.onClose = session.onClose;
});

// 6. Get Clean, Prioritized Local IP
function getPrioritizedIPs() {
    const interfaces = os.networkInterfaces();
    const primary = [];
    let tailscaleIp = null;
    const other = [];

    const virtualPatterns = /virtual|vethernet|vmware|vbox|docker|hyper-v|bluetooth|loopback|wsl|zerotier/i;

    for (const name of Object.keys(interfaces)) {
        for (const net of interfaces[name]) {
            if (net.family === 'IPv4' && !net.internal) {
                const item = { name, ip: net.address };
                if (/tailscale/i.test(name)) {
                    tailscaleIp = item;
                } else if (virtualPatterns.test(name)) {
                    other.push(item);
                } else {
                    primary.push(item);
                }
            }
        }
    }

    return {
        primary: primary.length > 0 ? primary : other,
        tailscale: tailscaleIp,
        other
    };
}

// 7. Start listening
server.listen(PORT, '0.0.0.0', () => {
    const { primary, tailscale, other } = getPrioritizedIPs();
    console.log('\n======================================================');
    console.log('         🚀 PC MOBILE REMOTE CONTROLLER 🚀            ');
    console.log('======================================================');
    console.log(` 💻 পিসির নাম   : [ ${config.pcName} ]`);
    console.log(` 🔑 পিন কোড     : [ ${config.pin} ]  (config.json থেকে চেঞ্জ করা যাবে)`);
    console.log('------------------------------------------------------');
    
    if (tailscale) {
        console.log(' 🛡️ টেলস্কেল গ্লোবাল লিঙ্ক (মোবাইল ডেটা / যেকোনো স্থান):');
        console.log(`  👉 http://${tailscale.ip}:${PORT}\n`);
    }

    console.log(' 📱 লোকাল ওয়াইফাই লিঙ্ক (একই ওয়াইফাইতে থাকলে):');
    if (primary.length > 0) {
        primary.forEach(i => {
            console.log(`  👉 http://${i.ip}:${PORT}  (${i.name})`);
        });
    } else {
        console.log(`  👉 http://localhost:${PORT}`);
    }

    console.log('------------------------------------------------------');
    console.log(' টিপস: মোবাইল ও পিসি টেলস্কেলে কানেক্ট থাকলে যেকোনো জায়গা থেকে চলবে।');
    console.log(' বন্ধ করতে কীবোর্ডে Ctrl + C চাপুন।');
    console.log('======================================================\n');
});

function captureScreenshotBuffer(quality = 55, scale = 0.75) {
    return new Promise((resolve, reject) => {
        if (!bridge || !bridgeReady || !bridge.stdin || bridge.stdin.destroyed) {
            return reject(new Error('PC bridge is not ready'));
        }
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                const idx = screenWaiters.indexOf(done);
                if (idx !== -1) screenWaiters.splice(idx, 1);
                reject(new Error('Screenshot timeout'));
            }
        }, 5000);
        const done = (buf) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(buf);
            }
        };
        screenWaiters.push(done);
        sendToBridge({ type: 'screenshot', quality, scale });
    });
}

module.exports = {
    attachClientSession,
    relayBinaryListeners,
    getSystemStats,
    captureScreenshotBuffer,
    authAlertListeners,
    sendToBridge
};
