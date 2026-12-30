// Outbound WebSocket Relay Client for permanent Cloudflare Workers URL
const tls = require('tls');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { attachClientSession, relayBinaryListeners } = require('./server.js');

function loadEnv() {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    try {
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
    } catch {}
}

loadEnv();

function getRelayConfig() {
    let relayUrl = process.env.RELAY_URL || '';
    let relaySecret = process.env.RELAY_SECRET || '';
    try {
        const cfgPath = path.join(__dirname, 'config.json');
        if (fs.existsSync(cfgPath)) {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            if (!relayUrl && cfg.relayUrl) relayUrl = cfg.relayUrl;
            if (!relaySecret && cfg.relaySecret) relaySecret = cfg.relaySecret;
        }
    } catch {}
    return { relayUrl: relayUrl.trim(), relaySecret: relaySecret.trim() };
}

function buildMaskedFrame(opcode, data) {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const len = payload.length;
    const mask = crypto.randomBytes(4);

    let header;
    if (len < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | len;
    } else if (len <= 65535) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }

    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
        masked[i] = payload[i] ^ mask[i % 4];
    }
    return Buffer.concat([header, mask, masked]);
}

function startRelayClient() {
    const { relayUrl, relaySecret } = getRelayConfig();
    if (!relayUrl) {
        console.log('[Relay] RELAY_URL not set in .env — skipping permanent Cloudflare Worker relay.');
        return;
    }

    let parsed;
    try {
        parsed = new URL(relayUrl);
    } catch (e) {
        console.error('[Relay] Invalid RELAY_URL:', relayUrl);
        return;
    }

    const isSecure = parsed.protocol === 'wss:';
    const host = parsed.hostname;
    const port = parsed.port ? Number(parsed.port) : (isSecure ? 443 : 80);
    const reqPath = (parsed.pathname || '/pc') + (parsed.search || '');

    let socket = null;
    let pingTimer = null;
    let reconnectTimer = null;
    let retryMs = 1500;
    const sessions = new Map();

    function cleanupSessions() {
        for (const s of sessions.values()) {
            s.onClose();
        }
        sessions.clear();
    }

    function sendBinaryFrame(buf) {
        if (!socket || socket.destroyed) return;
        const authedSessions = Array.from(sessions.values()).filter((s) => s.isAuthed());
        if (authedSessions.length === 0) return;
        if (socket.writableLength > 262144) {
            if (socket.writableLength < 524288) {
                const skipPayload = { type: 'frame_skip' };
                for (const s of authedSessions) {
                    s.sendRaw(skipPayload);
                }
            }
            return;
        }
        try {
            socket.write(buildMaskedFrame(0x02, buf));
        } catch {}
    }

    relayBinaryListeners.add(sendBinaryFrame);

    function connect() {
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }

        const wsKey = crypto.randomBytes(16).toString('base64');
        const opts = { host, port, servername: host };
        socket = isSecure ? tls.connect(opts) : net.connect({ host, port });

        let handshakeDone = false;
        let buffer = Buffer.alloc(0);

        const onConnect = () => {
            const headers = [
                `GET ${reqPath} HTTP/1.1`,
                `Host: ${host}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Key: ${wsKey}`,
                'Sec-WebSocket-Version: 13',
                `x-relay-secret: ${relaySecret}`,
                '\r\n'
            ];
            socket.write(headers.join('\r\n'));
        };

        socket.on(isSecure ? 'secureConnect' : 'connect', onConnect);

        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);

            if (!handshakeDone) {
                const headerEnd = buffer.indexOf('\r\n\r\n');
                if (headerEnd === -1) return;
                const head = buffer.subarray(0, headerEnd).toString('utf8');
                buffer = buffer.subarray(headerEnd + 4);

                if (!head.startsWith('HTTP/1.1 101')) {
                    console.error('[Relay] Handshake rejected:', head.split('\r\n')[0]);
                    socket.destroy();
                    return;
                }
                handshakeDone = true;
                retryMs = 1500;
                console.log(`[Relay] Connected permanently to ${relayUrl}`);
                try {
                    const tg = require('./telegram.js');
                    const publicUrl = `${isSecure ? 'https' : 'http'}://${host}`;
                    if (tg.notifyOnlineOnce) tg.notifyOnlineOnce(publicUrl);
                } catch {}

                if (pingTimer) clearInterval(pingTimer);
                pingTimer = setInterval(() => {
                    if (socket && !socket.destroyed) {
                        try { socket.write(buildMaskedFrame(0x09, Buffer.alloc(0))); } catch {}
                    }
                }, 20000);
            }

            while (buffer.length >= 2) {
                const b0 = buffer[0];
                const b1 = buffer[1];
                const opcode = b0 & 0x0f;
                const isMasked = (b1 & 0x80) !== 0;
                let payloadLen = b1 & 0x7f;
                let offset = 2;

                if (payloadLen === 126) {
                    if (buffer.length < 4) return;
                    payloadLen = buffer.readUInt16BE(2);
                    offset = 4;
                } else if (payloadLen === 127) {
                    if (buffer.length < 10) return;
                    payloadLen = Number(buffer.readBigUInt64BE(2));
                    offset = 10;
                }

                const maskLen = isMasked ? 4 : 0;
                const total = offset + maskLen + payloadLen;
                if (buffer.length < total) return;

                let mask = null;
                if (isMasked) {
                    mask = buffer.subarray(offset, offset + 4);
                    offset += 4;
                }

                const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
                if (isMasked && mask) {
                    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
                }
                buffer = buffer.subarray(total);

                if (opcode === 0x08) {
                    socket.destroy();
                    return;
                } else if (opcode === 0x09) {
                    try { socket.write(buildMaskedFrame(0x0a, payload)); } catch {}
                } else if (opcode === 0x01) {
                    handleRelayEnvelope(payload.toString('utf8'));
                }
            }
        });

        function handleRelayEnvelope(raw) {
            try {
                const env = JSON.parse(raw);
                const cid = env.__cid;
                if (!cid) return;

                if (env.closed) {
                    const s = sessions.get(cid);
                    if (s) {
                        s.onClose();
                        sessions.delete(cid);
                    }
                    return;
                }

                let session = sessions.get(cid);
                if (!session) {
                    const sendRaw = (dataObj) => {
                        if (!socket || socket.destroyed) return;
                        try {
                            socket.write(buildMaskedFrame(0x01, JSON.stringify({ __cid: cid, data: dataObj })));
                        } catch {}
                    };
                    const virtualClient = {
                        send: (replyStr) => {
                            if (!socket || socket.destroyed || Buffer.isBuffer(replyStr)) return;
                            try {
                                const dataObj = typeof replyStr === 'string' ? JSON.parse(replyStr) : replyStr;
                                sendRaw(dataObj);
                            } catch {}
                        }
                    };
                    const remoteIp = env.__ip && env.__ip !== 'unknown' ? env.__ip : cid;
                    session = attachClientSession(virtualClient, `relay:${remoteIp}`);
                    session.sendRaw = sendRaw;
                    sessions.set(cid, session);
                }

                if (env.data !== undefined) {
                    session.onMessage(env.data);
                }
            } catch {}
        }

        function scheduleRetry() {
            if (pingTimer) {
                clearInterval(pingTimer);
                pingTimer = null;
            }
            cleanupSessions();
            if (!reconnectTimer) {
                reconnectTimer = setTimeout(connect, retryMs);
                retryMs = Math.min(8000, Math.round(retryMs * 1.5));
            }
        }

        socket.on('close', scheduleRetry);
        socket.on('error', () => {
            if (socket && !socket.destroyed) socket.destroy();
        });
    }

    connect();
}

module.exports = { startRelayClient };
