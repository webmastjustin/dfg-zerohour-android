# DFG Zero Hour Online — Private Docker Server

A lightweight, self-hosted GeneralsOnline-compatible multiplayer server designed for **DFG Zero Hour v1.0.2+** on Android.

It handles:
- **In-app Sign In** (`Nickname` + shared `ROOM_PASSCODE`, auto-creating persistent user accounts in `./data/users.json`)
- **Chat Rooms & Custom Match Lobbies** (create, browse, join, passworded rooms, teams, colors, AI slots, map sync)
- **WebSocket P2P Signaling & Full-Mesh Checks** (actual match packets travel peer-to-peer)
- **Optional `coturn` STUN/TURN Relay** (for reliable 5G / strict-NAT connections)

---

## Quick Start

1. Copy `.env.example` to `.env` and set your `ROOM_PASSCODE` and `PUBLIC_BASE_URL`:
   ```bash
   cp .env.example .env
   ```

2. Pick your hosting mode:

   **A. VPS with your own domain (automatic Let's Encrypt HTTPS + TURN relay):**
   Point DNS `A` record `zh.dfgaming.net` → your VPS IP, open TCP `80, 443` and UDP `3478, 49160-49200`, set `TURN_HOST=zh.dfgaming.net` + `TURN_SECRET=...` in `.env`, then run:
   ```bash
   docker compose --profile caddy --profile turn up -d --build
   ```

   **B. Home server / NAS behind NAT (Cloudflare Tunnel — zero port forwarding):**
   Create a tunnel in Cloudflare Zero Trust pointing `zh.dfgaming.net` → `http://dfg-zh-online:8080`, paste `CLOUDFLARE_TUNNEL_TOKEN` into `.env`, then run:
   ```bash
   docker compose --profile tunnel up -d --build
   ```

   **C. Local LAN / Tailscale / Direct HTTP (quickest test):**
   ```bash
   docker compose up -d --build
   ```
   *(Or without Docker: `npm install && node index.js`)*

3. Verify it's alive:
   ```bash
   curl https://zh.dfgaming.net/health
   ```

4. In **DFG Zero Hour v1.0.2+** on Android:
   - Tap **DFG Online Account** on the Home screen.
   - Enter your **Server URL** (e.g. `https://zh.dfgaming.net`), your **Nickname**, and your **Passcode**, then tap **Sign In**.
   - Launch the game → **Multiplayer → Online → Custom Match**!
