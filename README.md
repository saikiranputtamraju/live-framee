# Quill — Free Fire Tournament WS OBS Overlay Studio

A broadcast-grade **Free Fire Tournament Operating WebSocket OBS Overlay Studio** designed for real **OBS Studio** production.

- **Separate Operator Tab (`/operator`)**: Control all 12 squads (Battle Royale) or Clash Squad 4v4, track alive/knocked/eliminated status, kills, wipes, Booyah banners, MVP spotlight, standings, zone timers, lower-thirds, tickers, and optional **OBS Studio WebSocket v5** scene switching.
- **Clean Viewer / OBS Browser Source Tab (`/overlay`)**: 100% viewer-only, transparent **1920×1080** broadcast overlay with **zero buttons or operator controls**. Drops straight into OBS Studio!
- **Real-Time WebSocket Sync + Draft/Staged Mode**: Works instantly across separate browser tabs, OBS Studio's Browser Source, and devices on your local Wi-Fi — with a **STAGED** mode so you can edit privately and click **Push Live (`P`)** only when ready.
- **Persistent JSON State + Undo**: Every tournament update is saved atomically to `data/state.json` so refreshing OBS never loses scores. Includes Undo (`Ctrl+Z`), Match Archiving, JSON Export/Import, and a `BroadcastChannel` fallback.

## Quick Start

```bash
npm install
npm start
```

Then open:
- **Studio Hub & URLs**: `http://localhost:3000/`
- **Operator Control Studio**: `http://localhost:3000/operator`
- **Clean OBS Overlay (Master)**: `http://localhost:3000/overlay`

## OBS Studio Setup

1. Open **OBS Studio** → **Sources** → **+** → **Browser**.
2. Set **URL** to `http://localhost:3000/overlay` (or one of the modular URLs below).
3. Set **Width**: `1920`, **Height**: `1080`.
4. Leave **Shutdown source when not visible** and **Refresh browser when scene becomes active** **unchecked** for flicker-free WebSocket sync.
5. Keep `http://localhost:3000/operator` open in a separate tab, second monitor, or mobile device on the same LAN.

### Modular OBS Browser Source URLs

| Scene / Source | URL |
| --- | --- |
| Master Live Overlay (all active layers) | `http://localhost:3000/overlay` |
| In-Match HUD (Top Bar + Side Board + Alerts) | `http://localhost:3000/overlay?mode=hud` |
| Top Match Bar Only | `http://localhost:3000/overlay?mode=topbar` |
| Side Live Team Board Only | `http://localhost:3000/overlay?mode=sideboard` |
| Kill & Squad Wipe Alert Feed Only | `http://localhost:3000/overlay?mode=alerts` |
| Overall Standings Fullscreen | `http://localhost:3000/overlay?mode=standings` |
| Current Match Results Fullscreen | `http://localhost:3000/overlay?mode=matchresults` |
| Booyah! Celebration Banner | `http://localhost:3000/overlay?mode=booyah` |
| MVP Spotlight Card | `http://localhost:3000/overlay?mode=mvp` |
| Lower-Third + Ticker | `http://localhost:3000/overlay?mode=lowerthird` |
| Starting Soon / BRB Countdown | `http://localhost:3000/overlay?mode=brb` |
| Clash Squad 4v4 Scoreboard | `http://localhost:3000/overlay?mode=clashsquad` |

Add `&bg=green`, `&bg=blue`, `&bg=dark`, or `&bg=checker` to preview transparency or chroma key.

### Optional OBS Studio WebSocket v5 Control

In OBS Studio, go to **Tools → WebSocket Server Settings**, enable the server (default port `4455`), then open the **OBS & Links** tab inside `/operator` to connect and switch scenes or toggle streaming/recording directly.

## Keyboard Shortcuts (in `/operator`)

- `P` — Push Staged changes live to OBS
- `B` — Toggle Booyah! banner
- `S` — Toggle Overall Standings
- `T` — Toggle Top Match Bar
- `L` — Toggle Lower-Third banner
- `Space` — Start / Pause Zone timer
- `Ctrl+Z` — Undo last live push
