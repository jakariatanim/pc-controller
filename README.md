# PC Controller

Control your Windows PC monitor, mouse, keyboard, power, and files directly from your mobile phone — over local Wi-Fi or anywhere via a **Cloudflare Workers + Durable Objects** WebSocket relay.

## Key Features

- **Persistent Live Monitor:** Low-latency binary JPEG stream (`Fast / 720p / HD`), pinch-to-zoom, direct tap-to-click, and Auto-Landscape fullscreen mode.
- **Multi-Threaded Win32 Bridge (`bridge.cs`):** Dedicated background capture thread so mouse and keyboard inputs execute without blocking during screen streaming, plus DPI awareness and Unicode typing (`SendInput`).
- **Precision Mouse Trackpad:** 1:1 sub-pixel accumulator trackpad, scroll rail, `Left`, `2x`, `Drag`, `Right`, and `1x–4x` speed presets.
- **Smart Keyboard & Clipboard:** Sticky `Ctrl / Alt / Shift / Win` modifiers, two-way PC ↔ Mobile clipboard sync, arrow keys, and quick shortcuts.
- **Two-Way File Transfer:** Chunked WebSocket transfer (up to 5 MB) between mobile and `Downloads\PCRemote\`.
- **Smart Telegram Bot (`telegram.js`):** Authorized-chat-only bot with instant PC screenshot, live `CPU / RAM / Disk` status, scheduled Shutdown/Sleep timer (`30m` / `60m` / cancel), confirmation-protected power menu, incoming file/clipboard sync, and wrong-PIN security alerts.
- **Permanent Cloudflare Workers Relay:** Uses Durable Objects WebSocket Hibernation API (`worker/`) with rate-limited PIN protection.

## Tech Stack

- **Desktop Bridge:** C# (.NET Framework `csc.exe`, Win32 `user32.dll` / GDI+ / `SendInput`)
- **PC Agent & Local Server:** Node.js (built-in `http`, `tls`, `net`, `crypto`, `child_process` — zero external npm dependencies)
- **Cloud Relay & Edge Assets:** Cloudflare Workers + Durable Objects (WebSocket Hibernation API) + Wrangler
- **Mobile Frontend:** Vanilla HTML5, CSS3, JavaScript (PWA with Service Worker)
- **Bot Integration:** Telegram Bot API (HTTPS long polling)

## Folder Structure

```text
├── public/              # Soft Slate Mobile PWA (HTML, CSS, JS, Service Worker)
├── worker/              # Cloudflare Worker + Durable Object (RelayRoom)
│   ├── src/index.js
│   └── wrangler.jsonc
├── android_app/         # Optional Android WebView wrapper source
├── bridge.cs            # Native Win32 C# bridge source (compiled to controller.exe)
├── server.js            # Local HTTP/WS server & shared session handler
├── ws_server.js         # Lightweight RFC 6455 WebSocket server
├── relay-client.js      # Outbound WSS client connecting PC -> Cloudflare Worker
├── telegram.js          # Authorized Telegram control & notification bot
├── runner.js            # Master runner (server + relay + telegram)
├── start.bat            # Interactive start (auto-compiles controller.exe)
├── start-silent.bat     # Background runner
├── stop.bat             # Stops PC Controller processes cleanly
├── install-service.bat  # Registers Windows Startup auto-launch
├── .env.example         # Dummy template for RELAY_URL and RELAY_SECRET
└── .gitignore           # Excludes .env, config.json, *.exe, keys, logs
```

## Local Setup & Usage

1. Copy `.env.example` to `.env` and fill in your own relay values (if using the Cloudflare Worker relay).
2. Run `start.bat` (or `install-service.bat` for Windows Startup auto-launch). It automatically compiles `bridge.cs` into `controller.exe`.
3. Edit `config.json` (generated locally) to set your `pcName`, `pin`, and optional Telegram bot credentials.
4. To deploy your own Cloudflare Worker relay:
   ```powershell
   cd worker
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put RELAY_SECRET
   ```

## Security Notice

- Never commit `.env`, `.dev.vars`, `config.json`, `credentials.json`, `token.json`, `*.pem`, `*.key`, or personal IP/URLs.
- Always change the default PIN to a strong 6-digit PIN; failed attempts are rate-limited and trigger Telegram security alerts.

## Author

**Jakaria Tanim**
- GitHub: https://github.com/jakariatanim
- LinkedIn: https://www.linkedin.com/in/jakaria-tanim/
- Email: jakaria.learn@gmail.com
