# CloudStream TV — TizenBrew Module (Samsung Tizen 5.5+)

A 10-foot **CloudStream TV** client and on-TV local proxy service packaged as a **TizenBrew Application Module** (`packageType: "app"`), engineered specifically for **Samsung Tizen 5.5 (2020 TVs — Chromium M69 + TizenBrew Node.js v4.4.3 runtime)**.

## Architecture Highlights
- **Zero Android APK / DEX dependency on TV:** Re-implements CloudStream's 10-foot TV experience (left navigation rail, Hero banner, Continue Watching, Search, Library/Bookmarks, Details/Episodes, Source/Audio/Subtitle pickers, and Settings).
- **Samsung Tizen 5.5 (`webapis.avplay`) Native Playback:** Uses `$WEBAPIS/webapis/webapis.js` and `<object type="application/avplayer">` on Tizen 5.5 TVs with hardware HLS/DASH/MP4/MKV decoding, aspect resizing (`LETTER_BOX` / `FULL_SCREEN` / `AUTO_ASPECT_RATIO`), embedded + external SRT/VTT subtitle rendering, remote color shortcuts (Red/Green/Yellow/Blue), and `visibilitychange` `suspend()`/`restore()` lifecycle handling. Automatically falls back to HTML5 `<video>` when previewed in a desktop browser.
- **On-TV TizenBrew Background Service (`service/index.js`, port `8890`):** Strict ES5 (Node v4.4.3 safe, zero external npm deps) running inside TizenBrew's service sandbox to provide:
  - `/proxy` — Streaming HTTP/HTTPS proxy injecting custom `Referer`, `User-Agent`, `Cookie`, and headers for AVPlay.
  - `/proxy/m3u8` — HLS master & media playlist rewriter routing segment/key URIs through `/proxy`.
  - `/api/fetch` — CORS-free JSON/HTML fetch proxy for Sync/Metadata/Subtitle APIs.
  - `/api/providers`, `/api/home`, `/api/search`, `/api/load`, `/api/links` — Mirrors CloudStream's `MainAPI` contract, with a built-in **OpenMovies** (public-domain Blender Open Movies + HLS test streams) provider out of the box and transparent forwarding to a **LAN Companion Bridge** (`X-Bridge-Url`).
- **Tizen 5.5 Chromium M69 Safe:** No optional chaining (`?.`), no nullish coalescing (`??`), no CSS flexbox `gap` (uses explicit margins so 2020 Samsung TVs render pixel-accurately).

---

## Installing on Your Samsung Tizen 5.5 TV via TizenBrew

1. **Install TizenBrew** on your Samsung Tizen 5.5 TV (using [TizenBrew Device Manager](https://github.com/reisxd/TizenBrew) or `sdb` + Tizen Studio once).
2. **Push this folder (`cloudstream-tizenbrew/`) to a public GitHub repository** (e.g., `https://github.com/<your-username>/cloudstream-tizenbrew`) or publish to npm.
   > TizenBrew fetches `package.json`, `app/*`, and `service/index.js` via jsDelivr (`https://cdn.jsdelivr.net/gh/<your-username>/<your-repo>/...`).
3. On your Samsung TV, open **TizenBrew** → **Module Manager** (Green button) → **Add Module** → enter:
   ```text
   gh/<your-username>/cloudstream-tizenbrew
   ```
4. Launch **CloudStream TV** from the TizenBrew module list!

---

## Local Preview & Testing (PC / Termux)

```bash
cd cloudstream-tizenbrew
npm run dev
```
- UI Preview: `http://127.0.0.1:8081/index.html` (use Arrow keys, Enter, and Esc to test TV D-pad navigation)
- Service Health: `http://127.0.0.1:8890/health`

---

## Connecting a LAN Companion Bridge (for `.cs3` Providers / Custom Sources)

Open **Sources** in CloudStream TV and enter your Companion Bridge base URL (e.g. `http://192.168.1.50:8765`). Any server exposing these CloudStream `MainAPI`-shaped JSON endpoints works automatically:

- `GET /api/providers` → `{ "providers": [{ "id": "...", "name": "...", "lang": "en", "hasMainPage": true }] }`
- `GET /api/home?provider=<id>` → `{ "featured": {...}, "items": [{ "name": "Row Title", "list": [...] }] }`
- `GET /api/search?provider=<id>&q=<query>` → `{ "results": [...] }`
- `GET /api/load?provider=<id>&url=<itemUrl>` → `{ "name": "...", "plot": "...", "episodes": [...], "dataUrl": "..." }`
- `POST /api/links?provider=<id>` (`{ "data": "..." }`) → `{ "links": [{ "name": "...", "url": "...", "referer": "...", "headers": {}, "quality": 1080, "type": "M3U8" }], "subtitles": [{ "lang": "English", "url": "..." }] }`

Links with custom `referer` or `headers` are automatically rewritten by the TV's local TizenBrew service (`/proxy` or `/proxy/m3u8`) so Samsung AVPlay plays them cleanly.
