const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, spawn } = require('child_process');
const serverApi = require('./server.js');

const configPath = path.join(__dirname, 'config.json');
let config = {};

function reloadConfig() {
    try {
        if (fs.existsSync(configPath)) {
            config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        }
    } catch (e) {}
}

reloadConfig();

let botToken = config.telegramBotToken || '';
let chatId = config.telegramChatId || '';
let currentUrl = '';
let lastUpdateId = 0;
let isPolling = false;
let onlineNotified = false;
let lastSecurityAlertAt = 0;
let sleepTimer = null;
let sleepTargetAt = 0;
let shutdownTargetAt = 0;
let pendingOpenUrl = '';

function getRelayPublicUrl() {
    let raw = process.env.RELAY_URL || config.relayUrl || '';
    if (!raw) {
        try {
            const envPath = path.join(__dirname, '.env');
            if (fs.existsSync(envPath)) {
                const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
                for (const line of lines) {
                    const m = line.trim().match(/^RELAY_URL\s*=\s*(.+)$/);
                    if (m) {
                        raw = m[1].trim().replace(/^["']|["']$/g, '');
                        break;
                    }
                }
            }
        } catch (e) {}
    }
    if (!raw) return '';
    try {
        const u = new URL(raw);
        const proto = u.protocol === 'wss:' ? 'https:' : 'http:';
        return `${proto}//${u.host}`;
    } catch (e) {
        return '';
    }
}

// Clean 6-Button Reply Keyboard (Zero Duplicates)
const replyKeyboard = {
    keyboard: [
        [{ text: "🔗 লাইভ লিংক" }, { text: "🟢 স্ট্যাটাস" }],
        [{ text: "📸 স্ক্রিনশট" }, { text: "🔒 পিসি লক" }],
        [{ text: "⏰ টাইমার শাটডাউন" }, { text: "⏻ পাওয়ার মেনু" }]
    ],
    resize_keyboard: true,
    is_persistent: true
};

function tgApi(method, payloadObj) {
    if (!botToken) return;
    const postData = JSON.stringify(payloadObj);
    const req = https.request({
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${botToken}/${method}`,
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(postData)
        }
    }, (res) => { res.resume(); });
    req.on('error', () => {});
    req.write(postData);
    req.end();
}

function sendTelegramMessage(toChatId, text, inlineKeyboard = null) {
    if (!botToken || !toChatId) return;
    const body = {
        chat_id: toChatId,
        text,
        parse_mode: 'HTML',
        reply_markup: inlineKeyboard ? { inline_keyboard: inlineKeyboard } : replyKeyboard
    };
    tgApi('sendMessage', body);
}

function sendTelegramPhoto(toChatId, jpegBuf, caption = '') {
    if (!botToken || !toChatId || !jpegBuf) return;
    const boundary = '----PCRemoteBoundary' + Date.now().toString(16);
    const parts = [];

    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${toChatId}\r\n`));
    if (caption) {
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n`));
    }
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="screen.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`));
    parts.push(jpegBuf);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

    const body = Buffer.concat(parts);
    const req = https.request({
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${botToken}/sendPhoto`,
        method: 'POST',
        headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length
        }
    }, (res) => { res.resume(); });
    req.on('error', () => {});
    req.write(body);
    req.end();
}

function notifyNewLink(url) {
    currentUrl = url;
    reloadConfig();
    botToken = config.telegramBotToken || '';
    chatId = config.telegramChatId || '';
    if (!botToken) return;

    const pcName = config.pcName || "My PC";
    const pin = config.pin || "1234";
    const msg = `🚀 <b>${pcName} চালু হয়েছে!</b>\n\n` +
                `🔗 <b>রিমোট কন্ট্রোল লিঙ্ক:</b>\n<a href="${url}">${url}</a>\n\n` +
                `🔑 <b>পিন কোড:</b> <code>${pin}</code>\n\n` +
                `💡 <i>নিচের বাটন দিয়ে স্ক্রিনশট, স্ট্যাটাস, টাইমার শাটডাউন বা ফাইল পাঠাতে পারবেন।</i>`;

    if (chatId) sendTelegramMessage(chatId, msg);
    if (!isPolling) startPolling();
}

function notifyOnlineOnce(url) {
    if (onlineNotified) return;
    onlineNotified = true;
    notifyNewLink(url);
}

// Unified Security Alert (Wrong PIN attempts)
if (serverApi.authAlertListeners) {
    serverApi.authAlertListeners.add((remoteKey, count) => {
        reloadConfig();
        botToken = config.telegramBotToken || '';
        chatId = config.telegramChatId || '';
        if (!botToken || !chatId) return;
        const now = Date.now();
        if (now - lastSecurityAlertAt < 60000) return;
        lastSecurityAlertAt = now;
        const msg = `🚨 <b>নিরাপত্তা অ্যালার্ট!</b>\n\n` +
                    `কেউ আপনার PC Remote-এ পরপর <b>${count} বার ভুল পিন</b> দিয়ে ঢোকার চেষ্টা করেছে।\n` +
                    `🌐 সোর্স: <code>${String(remoteKey).slice(0, 48)}</code>`;
        sendTelegramMessage(chatId, msg);
    });
}

function getDiskSummary(cb) {
    exec('powershell -NoProfile -Command "Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -ne $null -or $_.Free -ne $null } | Select-Object Name, @{N=\'FreeGB\';E={[math]::Round($_.Free/1GB,1)}} | ConvertTo-Json -Compress"', (err, stdout) => {
        if (err || !stdout) return cb('');
        try {
            const parsed = JSON.parse(stdout.trim());
            const list = Array.isArray(parsed) ? parsed : [parsed];
            const txt = list.map(d => `${d.Name}: ${d.FreeGB} GB ফ্রি`).join(' · ');
            cb(txt);
        } catch {
            cb('');
        }
    });
}

function scheduleShutdownMinutes(mins) {
    const sec = Math.max(60, Math.round(mins * 60));
    if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = null; sleepTargetAt = 0; }
    shutdownTargetAt = Date.now() + sec * 1000;
    exec(`shutdown /a >nul 2>&1 & shutdown /s /t ${sec}`);
}

function scheduleSleepMinutes(mins) {
    const ms = Math.max(60000, Math.round(mins * 60000));
    exec('shutdown /a >nul 2>&1');
    shutdownTargetAt = 0;
    if (sleepTimer) clearTimeout(sleepTimer);
    sleepTargetAt = Date.now() + ms;
    sleepTimer = setTimeout(() => {
        sleepTimer = null;
        sleepTargetAt = 0;
        if (serverApi.sendToBridge) serverApi.sendToBridge({ type: 'system', action: 'sleep' });
    }, ms);
}

function cancelAllTimers() {
    exec('shutdown /a >nul 2>&1');
    shutdownTargetAt = 0;
    if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
        sleepTargetAt = 0;
    }
}

function downloadTelegramFile(fileId, fileName, toChatId) {
    https.get(`https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => {
            try {
                const json = JSON.parse(raw);
                if (!json.ok || !json.result || !json.result.file_path) {
                    return sendTelegramMessage(toChatId, '❌ ফাইলটি ডাউনলোড করা যায়নি (সম্ভবত ২০MB-এর বেশি)।');
                }
                const fileUrl = `https://api.telegram.org/file/bot${botToken}/${json.result.file_path}`;
                const destDir = path.join(os.homedir(), 'Downloads', 'PCRemote');
                fs.mkdirSync(destDir, { recursive: true });
                const safeName = path.basename(fileName || path.basename(json.result.file_path)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
                const destPath = path.join(destDir, safeName);
                const out = fs.createWriteStream(destPath);
                https.get(fileUrl, (fRes) => {
                    fRes.pipe(out);
                    out.on('finish', () => {
                        out.close();
                        sendTelegramMessage(toChatId, `✅ ফাইল পিসিতে সেভ হয়েছে:\n<code>Downloads\\PCRemote\\${safeName}</code>`);
                    });
                }).on('error', () => {
                    sendTelegramMessage(toChatId, '❌ ফাইল সেভ ব্যর্থ হয়েছে।');
                });
            } catch {
                sendTelegramMessage(toChatId, '❌ ফাইল প্রসেস করা যায়নি।');
            }
        });
    }).on('error', () => {});
}

function handleCallbackQuery(cq) {
    if (!cq || !cq.message) return;
    reloadConfig();
    const fromId = cq.message.chat.id;
    if (!config.telegramChatId || String(fromId) !== String(config.telegramChatId)) return;

    const data = cq.data || '';
    tgApi('answerCallbackQuery', { callback_query_id: cq.id });

    if (data === 'timer_shut_30') {
        scheduleShutdownMinutes(30);
        sendTelegramMessage(fromId, '⏰ <b>৩০ মিনিট পর</b> পিসি অটোমেটিক শাটডাউন হবে।\nবাতিল করতে "টাইমার বাতিল" চাপুন।');
    } else if (data === 'timer_shut_60') {
        scheduleShutdownMinutes(60);
        sendTelegramMessage(fromId, '⏰ <b>১ ঘণ্টা পর</b> পিসি অটোমেটিক শাটডাউন হবে।\nবাতিল করতে "টাইমার বাতিল" চাপুন।');
    } else if (data === 'timer_sleep_30') {
        scheduleSleepMinutes(30);
        sendTelegramMessage(fromId, '🌙 <b>৩০ মিনিট পর</b> পিসি Sleep মোডে যাবে।');
    } else if (data === 'timer_cancel') {
        cancelAllTimers();
        sendTelegramMessage(fromId, '✅ সব শাটডাউন/স্লিপ টাইমার বাতিল করা হয়েছে।');
    } else if (data === 'pwr_ask_sleep') {
        sendTelegramMessage(fromId, '🌙 আপনি কি এখনই পিসি <b>Sleep</b> করতে চান?', [[
            { text: 'হ্যাঁ, Sleep করুন', callback_data: 'pwr_do_sleep' },
            { text: 'বাতিল', callback_data: 'pwr_cancel' }
        ]]);
    } else if (data === 'pwr_ask_restart') {
        sendTelegramMessage(fromId, '🔄 আপনি কি এখনই পিসি <b>Restart</b> করতে চান?', [[
            { text: 'হ্যাঁ, Restart করুন', callback_data: 'pwr_do_restart' },
            { text: 'বাতিল', callback_data: 'pwr_cancel' }
        ]]);
    } else if (data === 'pwr_ask_shutdown') {
        sendTelegramMessage(fromId, '⏻ আপনি কি এখনই পিসি <b>Shutdown</b> করতে চান?', [[
            { text: 'হ্যাঁ, Shutdown করুন', callback_data: 'pwr_do_shutdown' },
            { text: 'বাতিল', callback_data: 'pwr_cancel' }
        ]]);
    } else if (data === 'pwr_do_sleep') {
        sendTelegramMessage(fromId, '🌙 পিসি Sleep মোডে যাচ্ছে...');
        if (serverApi.sendToBridge) serverApi.sendToBridge({ type: 'system', action: 'sleep' });
    } else if (data === 'pwr_do_restart') {
        sendTelegramMessage(fromId, '🔄 পিসি রিস্টার্ট হচ্ছে...');
        exec('shutdown /r /t 2');
    } else if (data === 'pwr_do_shutdown') {
        sendTelegramMessage(fromId, '⏻ পিসি বন্ধ হচ্ছে...');
        exec('shutdown /s /t 2');
    } else if (data === 'pwr_cancel') {
        sendTelegramMessage(fromId, '✅ বাতিল করা হয়েছে।');
    } else if (data === 'open_last_url') {
        if (pendingOpenUrl && (pendingOpenUrl.startsWith('http://') || pendingOpenUrl.startsWith('https://'))) {
            if (serverApi.sendToBridge) serverApi.sendToBridge({ type: 'open_url', url: pendingOpenUrl });
            sendTelegramMessage(fromId, `🌐 পিসির ব্রাউজারে ওপেন করা হয়েছে:\n${pendingOpenUrl}`);
        }
    }
}

function handleCommand(msg) {
    if (!msg) return;

    reloadConfig();
    const fromId = msg.chat.id;
    // Strict authorization check: ignore all commands from unauthorized chats
    if (!config.telegramChatId || String(fromId) !== String(config.telegramChatId)) {
        return;
    }

    // Handle incoming files / photos (<=20MB Telegram limit) -> save to Downloads\PCRemote\
    if (msg.document) {
        return downloadTelegramFile(msg.document.file_id, msg.document.file_name, fromId);
    }
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        const best = msg.photo[msg.photo.length - 1];
        return downloadTelegramFile(best.file_id, `tg_photo_${Date.now()}.jpg`, fromId);
    }
    if (msg.video) {
        return downloadTelegramFile(msg.video.file_id, msg.video.file_name || `tg_video_${Date.now()}.mp4`, fromId);
    }
    if (msg.audio) {
        return downloadTelegramFile(msg.audio.file_id, msg.audio.file_name || `tg_audio_${Date.now()}.mp3`, fromId);
    }

    if (!msg.text) return;

    const text = msg.text.trim();
    const pcName = config.pcName || "My PC";
    const pin = config.pin || "1234";

    if (!currentUrl) currentUrl = getRelayPublicUrl();
    if (!currentUrl) {
        try {
            const pubFile = path.join(__dirname, 'public_url.txt');
            if (fs.existsSync(pubFile)) currentUrl = fs.readFileSync(pubFile, 'utf8').trim();
        } catch (e) {}
    }

    const t = text.toLowerCase();

    if (t.includes('লাইভ লিংক') || t === 'link' || t === '/start' || t === '/help') {
        if (currentUrl) {
            const reply = `🔗 <b>আপনার পিসির স্থায়ী রিমোট লিঙ্ক:</b>\n\n` +
                          `<a href="${currentUrl}">${currentUrl}</a>\n\n` +
                          `🔑 <b>পিন কোড:</b> <code>${pin}</code>`;
            sendTelegramMessage(fromId, reply);
        } else {
            sendTelegramMessage(fromId, "⏳ রিমোট লিঙ্ক তৈরি হচ্ছে... কয়েক সেকেন্ড পর আবার চাপুন।");
        }
        return;
    }

    if (t.includes('স্ট্যাটাস') || t === 'status' || t === '/status') {
        const stats = serverApi.getSystemStats ? serverApi.getSystemStats() : { cpu: '--', memUsedPct: '--', memUsedGb: '--', memTotalGb: '--', uptimeMin: Math.floor(os.uptime() / 60) };
        getDiskSummary((diskTxt) => {
            let timerInfo = '';
            if (shutdownTargetAt > Date.now()) {
                timerInfo = `\n⏰ <b>শাটডাউন টাইমার:</b> ~${Math.ceil((shutdownTargetAt - Date.now()) / 60000)} মিনিট বাকি`;
            } else if (sleepTargetAt > Date.now()) {
                timerInfo = `\n🌙 <b>স্লিপ টাইমার:</b> ~${Math.ceil((sleepTargetAt - Date.now()) / 60000)} মিনিট বাকি`;
            }
            const reply = `🟢 <b>${pcName} অনলাইনে সচল আছে!</b>\n\n` +
                          `⚡ <b>CPU:</b> ${stats.cpu}% · <b>RAM:</b> ${stats.memUsedPct}% (${stats.memUsedGb}/${stats.memTotalGb} GB)\n` +
                          `⏱ <b>পিসি আপটাইম:</b> ${stats.uptimeMin} মিনিট` +
                          (diskTxt ? `\n💾 <b>ডিস্ক:</b> ${diskTxt}` : '') +
                          timerInfo +
                          `\n🔗 <a href="${currentUrl}">${currentUrl || 'সংযুক্ত হচ্ছে...'}</a>`;
            sendTelegramMessage(fromId, reply);
        });
        return;
    }

    if (t.includes('স্ক্রিনশট') || t === '/screenshot' || t === 'screenshot') {
        if (!serverApi.captureScreenshotBuffer) {
            return sendTelegramMessage(fromId, '❌ স্ক্রিনশট সার্ভিস প্রস্তুত নয়।');
        }
        serverApi.captureScreenshotBuffer(60, 0.8)
            .then((buf) => sendTelegramPhoto(fromId, buf, `📸 ${pcName} — লাইভ স্ক্রিন`))
            .catch(() => sendTelegramMessage(fromId, '❌ স্ক্রিনশট নেওয়া যায়নি (পিসি লক স্ক্রিনে থাকলে এটি কাজ করে না)।'));
        return;
    }

    if (t.includes('পিসি লক') || t === 'lock' || t === '/lock') {
        exec('rundll32.exe user32.dll,LockWorkStation');
        sendTelegramMessage(fromId, "🔒 <b>পিসি সফলভাবে লক করা হয়েছে!</b>");
        return;
    }

    if (t.includes('টাইমার শাটডাউন') || t.startsWith('/shutdown') || t.startsWith('/sleep')) {
        const mShut = t.match(/^\/shutdown\s+(\d+)/);
        const mSleep = t.match(/^\/sleep\s+(\d+)/);
        if (mShut) {
            const mins = Math.max(1, Math.min(720, parseInt(mShut[1], 10)));
            scheduleShutdownMinutes(mins);
            return sendTelegramMessage(fromId, `⏰ <b>${mins} মিনিট পর</b> পিসি অটোমেটিক শাটডাউন হবে।`);
        }
        if (mSleep) {
            const mins = Math.max(1, Math.min(720, parseInt(mSleep[1], 10)));
            scheduleSleepMinutes(mins);
            return sendTelegramMessage(fromId, `🌙 <b>${mins} মিনিট পর</b> পিসি Sleep মোডে যাবে।`);
        }
        return sendTelegramMessage(fromId, '⏰ <b>অটো-শাটডাউন / স্লিপ টাইমার বেছে নিন:</b>', [
            [{ text: '৩০ মিনিট পর শাটডাউন', callback_data: 'timer_shut_30' }, { text: '১ ঘণ্টা পর শাটডাউন', callback_data: 'timer_shut_60' }],
            [{ text: '৩০ মিনিট পর স্লিপ', callback_data: 'timer_sleep_30' }, { text: '❌ টাইমার বাতিল', callback_data: 'timer_cancel' }]
        ]);
    }

    if (t.includes('পাওয়ার মেনু') || t === '/power') {
        return sendTelegramMessage(fromId, '⏻ <b>পাওয়ার অপশন বেছে নিন:</b>', [
            [{ text: '🌙 Sleep', callback_data: 'pwr_ask_sleep' }, { text: '🔄 Restart', callback_data: 'pwr_ask_restart' }],
            [{ text: '⏻ Shutdown', callback_data: 'pwr_ask_shutdown' }, { text: 'বাতিল', callback_data: 'pwr_cancel' }]
        ]);
    }

    // Smart text/URL handler -> copy to PC clipboard + offer Open in Browser for URLs
    try {
        const clipProc = spawn('clip', [], { stdio: ['pipe', 'ignore', 'ignore'] });
        clipProc.stdin.write(text);
        clipProc.stdin.end();
    } catch {}

    if (text.startsWith('http://') || text.startsWith('https://')) {
        pendingOpenUrl = text;
        sendTelegramMessage(fromId, '📋 লিংকটি পিসির ক্লিপবোর্ডে কপি হয়েছে। ব্রাউজারে ওপেন করবেন?', [[
            { text: '🌐 পিসিতে ওপেন করুন', callback_data: 'open_last_url' }
        ]]);
    } else {
        sendTelegramMessage(fromId, '📋 লেখাটি পিসির ক্লিপবোর্ডে কপি হয়েছে (Ctrl+V চাপলেই পেস্ট হবে)।');
    }
}

function startPolling() {
    if (!botToken || isPolling) return;
    isPolling = true;

    function poll() {
        const reqPath = `/bot${botToken}/getUpdates?offset=${lastUpdateId + 1}&timeout=1`;
        const req = https.get({
            hostname: 'api.telegram.org',
            port: 443,
            path: reqPath,
            timeout: 5000
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    if (json.ok && Array.isArray(json.result)) {
                        for (const update of json.result) {
                            lastUpdateId = update.update_id;
                            if (update.callback_query) {
                                handleCallbackQuery(update.callback_query);
                            } else if (update.message) {
                                handleCommand(update.message);
                            }
                        }
                    }
                } catch (e) {}
                setTimeout(poll, 400);
            });
        });

        req.on('error', () => { setTimeout(poll, 1500); });
        req.on('timeout', () => { req.destroy(); setTimeout(poll, 400); });
    }

    poll();
    console.log('[Telegram] Smart Bot listener active.');
}

module.exports = {
    notifyNewLink,
    notifyOnlineOnce,
    startPolling
};
