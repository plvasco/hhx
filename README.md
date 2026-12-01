# HHX

## Spartan Rush 🏃🔥

Browser-based endless obstacle runner themed on Spartan obstacle course racing.
Jump fire, crawl barbed wire, throw spears — miss an obstacle and you're doing burpees.

**Play it live:** https://hhx-spartan-rush.azurewebsites.net

### Repo layout

| Path | What |
|---|---|
| [`spartan-rush/public/`](spartan-rush/public) | The game — vanilla HTML5 canvas + JS, zero dependencies, no build step |
| [`spartan-rush/server.js`](spartan-rush/server.js) | Zero-dependency Node 20 server: serves the game + `/api/scores` leaderboard API backed by Azure Table Storage (managed identity) |
| [`docs/architecture.md`](docs/architecture.md) | Full architecture: Azure resources, deployment flow, security, costs |

### Controls

- **Space / ↑** — jump (and spear throw when prompted)
- **↓ (hold)** — crawl
- Touch: tap top half = jump, hold bottom half = crawl

### Hosting

Azure App Service (Linux, Node 20, F1 Free) + Azure Table Storage for the global
leaderboard. Deployed via Kudu zip-deploy — see the architecture doc for the full
REST-based flow (no Azure CLI or npm required).

### Run locally

Requires Node 20+ (no packages to install):

```
node spartan-rush/server.js
# open http://localhost:8080
```

Without Azure credentials the leaderboard runs in in-memory mode automatically.
