# PC Remote Cloud

Control your Windows PC monitor, mouse, keyboard, power, and files directly from your mobile phone — over local Wi-Fi or anywhere in the world via a permanent **Cloudflare Workers + Durable Objects** WebSocket relay.

## Features

- **Persistent Live Monitor:** Low-latency binary JPEG stream (`Fast / 720p / HD`), pinch-to-zoom, direct tap-to-click, and Auto-Landscape fullscreen mode.
- **Multi-Threaded Win32 Bridge (`bridge.cs`):** Dedicated background capture thread so mouse and keyboard inputs execute with zero blocking even during screen streaming, plus DPI awareness and Unicode typing (`SendInput`).
- **Precision Mouse Trackpad:** 1:1 sub-pixel accumulator trackpad, scroll rail, `Left`, `2x`, `Drag`, `Right`, and `1x–4x` cursor speed presets.
- **Smart Keyboard & Clipboard:** Sticky `Ctrl / Alt / Shift / Win` modifiers, two-way PC ↔ Mobile clipboard sync, arrow keys, and quick shortcuts.
- **Two-Way File Transfer:** Chunked WebSocket transfer (up to 5 MB) between mobile and `Downloads\PCRemote\`, compatible with Cloudflare Durable Object limits.
- **Smart Telegram Bot (`telegram.js`):** Authorized-chat-only bot with instant PC screenshot, live `CPU / RAM / Disk` status, scheduled Shutdown/Sleep timer (`30m` / `60m` / cancel), confirmation-protected power menu, incoming file/clipboard sync, and wrong-PIN security alerts.
- **Permanent Cloudflare Workers Relay:** Uses Durable Objects WebSocket Hibernation API (`worker/`) for a permanent `*.workers.dev` URL with rate-limited PIN protection.

## Project Structure

```text
├── public/              # Soft Slate Mobile PWA (HTML, CSS, JS, Service Worker)
├── worker/              # Cloudflare Worker + Durable Object (RelayRoom)
│   ├── src/index.js
│   └── wrangler.jsonc
├── bridge.cs            # Native Win32 C# bridge source (compiled to controller.exe)
├── server.js            # Local HTTP/WS server & shared session handler
├── relay-client.js      # Outbound WSS client connecting PC -> Cloudflare Worker
├── telegram.js          # Authorized Telegram control & notification bot
├── runner.js            # Master runner (server + relay + telegram)
├── start.bat            # Interactive start (auto-compiles controller.exe)
├── start-silent.bat     # Background runner
├── stop.bat             # Stops PC Remote processes cleanly
├── install-service.bat  # Registers Windows Startup auto-launch
├── .env.example         # Template for RELAY_URL and RELAY_SECRET
└── .gitignore           # Excludes .env, config.json, *.exe, logs
```

## Setup

### 1. Local Setup
1. Run `start.bat` (or `install-service.bat` for Windows Startup auto-launch). It automatically compiles `bridge.cs` into `controller.exe` using the built-in .NET C# compiler.
2. Edit `config.json` (created automatically on first run) to set your `pcName`, `pin`, and optional Telegram bot credentials.

### 2. Permanent Cloudflare Workers Relay (Free Tier)
1. Deploy the Worker:
   ```powershell
   cd worker
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put RELAY_SECRET
   ```
2. Copy `.env.example` to `.env` in the project root and set:
   ```env
   RELAY_URL=wss://<your-worker>.workers.dev/pc
   RELAY_SECRET=<same-secret-you-entered>
   ```
3. Restart the PC service (`stop.bat` then `install-service.bat`).
4. Open `https://<your-worker>.workers.dev` on your phone and tap **Add to Home Screen**.

## Security Notes
- Never commit `.env`, `config.json`, or `worker/.dev.vars` (all ignored in `.gitignore`).
- PIN login includes brute-force rate limiting (5 failed attempts -> 30s temporary lock) and Telegram alerts.
