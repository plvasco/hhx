# Spartan Rush — Architecture

> Browser-based endless-runner game themed on Spartan obstacle course racing,
> hosted on **Azure App Service** (customer requirement — not Static Web Apps).

---

## 1. Overview

| | |
|---|---|
| **App** | Spartan Rush — HTML5 canvas endless runner + global leaderboard |
| **Platform** | Web (desktop + mobile touch) |
| **Hosting** | Azure App Service (Linux, Node 20) — serves game + leaderboard API |
| **Data** | Azure Table Storage (`scores` table) via managed identity |
| **Tenant** | `eb00ff1d-bc6e-4700-a2b4-fe866ad36108` |
| **Subscription** | HHX Azure EA — `c27ccbbe-53a7-4b61-9441-b26f22f791ba` |
| **Region** | `eastus2` |
| **Deploy identity** | Service principal `1fc03afe-07cc-4866-bcb1-6a63055ab33c` (credentials in `~/Documents/.env`) |

## 2. Architecture diagram

```mermaid
flowchart LR
    subgraph Client["Player's browser"]
        G[index.html + game.js<br/>HTML5 Canvas]
        LS[(localStorage<br/>offline cache of<br/>personal best)]
        G --> LS
    end

    subgraph Azure["Azure — rg: hhx-spartan-rush-rg (eastus2)"]
        ASP[App Service Plan<br/>F1 Free, Linux]
        APP[App Service hhx-spartan-rush<br/>Node 20 — zero-dep server.js<br/>static files + /api/scores]
        MI([System-assigned<br/>managed identity])
        TBL[(Storage account hhxspartanrushsa<br/>Table: scores)]
        ASP --- APP
        APP --- MI
        MI -- "Storage Table Data Contributor<br/>Entra token via IMDS" --> TBL
    end

    G <-- "HTTPS: game assets +<br/>GET/POST /api/scores" --> APP

    subgraph Deploy["Deployment (no local CLI/Node required)"]
        ENV[.env service principal] --> TOK[Entra ID token<br/>client_credentials]
        TOK --> ARM[ARM REST<br/>create RG / plan / app /<br/>storage / role assignment]
        TOK --> KUDU[Kudu zip-deploy REST<br/>POST /api/zipdeploy]
        KUDU --> APP
    end
```

## 3. Azure resources

| Resource | Name | SKU / config | Notes |
|---|---|---|---|
| Resource group | `hhx-spartan-rush-rg` | `eastus2` | isolated for clean teardown |
| App Service Plan | `hhx-spartan-rush-plan` | **F1 (Free)**, Linux | 60 CPU-min/day, no Always-On; upgrade to **B1** (~$13/mo) if customer needs SLA/custom domain TLS |
| App Service | `hhx-spartan-rush` | Linux, `NODE\|20-lts`, startup `node server.js`, system-assigned managed identity | URL: `https://hhx-spartan-rush.azurewebsites.net` |
| Storage account | `hhxspartanrushsa` | Standard LRS, Table Storage, `scores` table | global leaderboard persistence; shared-key access disabled (Entra-only) |
| Role assignment | — | **Storage Table Data Contributor** → app's managed identity, scoped to the storage account | no keys/connection strings anywhere |

**Why App Service over SWA:** customer requirement; also hosts the leaderboard API
on the same instance — no separate Functions resource needed.

**Why Linux + zero-dependency Node:** a single `server.js` using only Node built-ins
(`http`, `fs`, `crypto`) serves the static game and the `/api/scores` endpoints.
No `npm install`, no `node_modules`, no build step — the zip deploy stays trivial
and nothing needs Node.js installed on the dev machine.

## 4. Application design

### Frontend (no build tooling)
- `index.html` — page shell, HUD (distance, tier, burpee count), touch zones, leaderboard panel
- `game.js` — vanilla JS game loop (`requestAnimationFrame`), no frameworks, no bundler
- Rendering: canvas shapes/emoji sprites in v1 (swap for sprite sheet later)

### Backend (`server.js`, zero dependencies)
- Node 20 built-ins only: `http` (server), `fs` (static files), IMDS fetch for the managed-identity token
- Routes:
  - `GET /*` → static game files
  - `GET /api/scores` → top 20 scores (JSON)
  - `POST /api/scores` → submit `{ name, distance, tier }`

### Game model
| Mechanic | Rule |
|---|---|
| Movement | auto-run; speed scales with tier |
| Inputs | `Space`/`↑`/tap-top = jump · `↓`/hold-bottom = crawl |
| Penalty | missed obstacle → automatic burpee animation (~3 s time loss) |
| Score | distance (meters) + obstacles cleared |
| Tiers | **Sprint** 0–5K → **Super** 5K–10K → **Beast** 10K+ · survive all three = **Trifecta badge** |

### Obstacles → inputs
| Obstacle | Action | Tier introduced |
|---|---|---|
| Fire Jump | jump | Sprint |
| Over-Walls (4'/6'/8') | jump | Sprint |
| Barbed Wire Crawl | crawl | Sprint |
| Rolling Mud / Water Pits | jump | Super |
| Slip Wall | late-timed jump | Super |
| Spear Throw | tap in timing window | Beast |

### Leaderboard (global, Table Storage)
- `scores` table in `hhxspartanrushsa`:
  - **PartitionKey** `global` · **RowKey** = zero-padded inverted distance + timestamp (so Table Storage returns descending order natively)
  - Properties: `name` (≤ 20 chars, sanitized), `distance` (int, meters), `tier` (Sprint/Super/Beast), `trifecta` (bool), `createdAt`
- Server validates input (name whitelist regex, distance sanity cap vs. run duration) and rate-limits POSTs per IP
- Browser keeps the player's personal best in localStorage as an offline fallback/cache

## 5. Deployment flow

All steps use the service principal — **no Azure CLI or Node.js on the dev machine**.

```text
1. Token    POST https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token
            grant_type=client_credentials  scope=https://management.azure.com/.default

2. Infra    PUT  .../resourcegroups/hhx-spartan-rush-rg                        (ARM)
            PUT  .../serverfarms/hhx-spartan-rush-plan      sku=F1, Linux      (ARM)
            PUT  .../sites/hhx-spartan-rush                 NODE|20-lts,       (ARM)
                 identity=SystemAssigned, startup: node server.js
            PUT  .../storageAccounts/hhxspartanrushsa       Standard_LRS       (ARM)
            PUT  .../tableServices/default/tables/scores                       (ARM)
            PUT  .../roleAssignments/{guid}                                    (ARM)
                 Storage Table Data Contributor → app managed identity

3. Creds    POST .../sites/hhx-spartan-rush/config/publishingcredentials/list  (ARM)
            → Kudu basic-auth user/password

4. Deploy   Zip index.html + game.js + server.js
            POST https://hhx-spartan-rush.scm.azurewebsites.net/api/zipdeploy  (Kudu)

5. Verify   GET https://hhx-spartan-rush.azurewebsites.net        → 200, game page
            GET https://hhx-spartan-rush.azurewebsites.net/api/scores → 200, JSON
```

## 6. Security

- SP credentials live only in `~/Documents/.env` (key=value format); never committed or baked into the app
- **No storage keys anywhere:** the app reaches Table Storage with its system-assigned
  managed identity (token from IMDS); storage account disables shared-key access
- App Service enforces HTTPS by default (`httpsOnly: true` set at creation)
- Least privilege: SP needs **Contributor** scoped to `hhx-spartan-rush-rg` only
  (currently broader — subscription scope on HHX Azure EA; can be narrowed);
  the app's managed identity gets only **Storage Table Data Contributor** on the one storage account
- Leaderboard API sanitizes `name`, caps `distance`, and rate-limits POSTs per IP

## 7. Cost

| Tier | Monthly | Limits |
|---|---|---|
| **F1 Free** (target) | $0 | 60 CPU-min/day, 1 GB storage, no Always-On (cold starts), no custom-domain TLS |
| B1 Basic (if required) | ~$13 | Always-On, custom domains + TLS, 100 ACU |
| Table Storage (Standard LRS) | pennies | pay-per-GB/transaction — leaderboard traffic is negligible |

## 8. Milestones

1. **M1 — Runner core:** loop, jump/crawl, 3 obstacles, collision, burpee penalty, score
2. **M2 — Spartan flavor:** tier progression, all 6 obstacles, Trifecta badge
3. **M3 — Infra + leaderboard:** App Service (Linux/Node), storage account + `scores` table, managed-identity role, `server.js` API, leaderboard UI
4. **M4 — Deploy & verify:** Kudu zip-deploy, live URL + `/api/scores` round-trip verified

## 9. Teardown

Delete one resource group — removes plan, app, and storage:

```text
DELETE https://management.azure.com/subscriptions/c27ccbbe-53a7-4b61-9441-b26f22f791ba/resourcegroups/hhx-spartan-rush-rg?api-version=2021-04-01
```
