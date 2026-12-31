# AbcPay v2

Modern rebuild of the AbcPay wallet with the **Chronik Wallet Service (CWS)** — a coordination backend with a **BWS-compatible API** — supporting **eCash (XEC)** and **Dogecoin (DOGE)** only, powered by the **Chronik indexer**.

> Naming: **CWS** is the service; **BWS-compatible** describes its API surface (routes, headers, payloads), which is kept for BWC tooling and legacy AbcPay v1 clients. The legacy `bitcore-wallet-service`/MongoDB stack is no longer involved.

## Architecture

```
┌─────────────────────┐     BWS-compatible API     ┌─────────────────────┐
│   abcpay-web        │ ◄────────────────────────► │   abcpay-api (CWS)  │
│   React + Vite      │                            │   Node + Hono       │
│   (familiar UI)     │                            │   Drizzle + Postgres│
└─────────────────────┘                            └──────────┬──────────┘
└─────────────────────┘                            └──────────┬──────────┘
                                                              │
                                                   ┌──────────▼──────────┐
                                                   │   Chronik Indexer   │
                                                   │   XEC + DOGE        │
                                                   └─────────────────────┘
```

### What's included

| Component | Tech | Purpose |
|-----------|------|---------|
| `apps/abcpay-web` | React 19, Vite, Tailwind | Wallet UI (Home / Wallets / Scan tabs) |
| `apps/abcpay-api` | Node, Hono, Drizzle | Chronik Wallet Service (CWS) with a BWS-compatible API |
| `packages/abcpay-models` | Zod | Shared types and validation |
| `packages/abcpay-wallet-core` | chronik-client | Blockchain data via Chronik |

### Supported features

- XEC and DOGE wallets only
- m-of-n multisig shared wallets
- Transaction proposal coordination (create, sign, reject, broadcast)
- Live wallet updates over SSE (`proposal.created`, `proposal.signed`, `proposal.rejected`, `proposal.broadcast`, `wallet.joined`, `wallet.complete`, `wallet.activity`); the web keeps one signed stream per wallet, refreshes balances on events, and falls back to 8s polling if the stream drops
- Push notifications for on-chain activity: while a wallet has an open stream, its known addresses are watched on Chronik WebSocket subscriptions (ref-counted, lazy per chain, auto-resubscribed on reconnect); incoming/outgoing txs are matched by script and pushed as `wallet.activity` with `direction` and `msgType` (`TX_ADDED_TO_MEMPOOL`, `TX_CONFIRMED`, `TX_FINALIZED`, ...)
- Chronik-backed UTXO lookup and tx broadcast
- SLP and ALP tokens: balances shown as tiles per wallet (protocol badge, ticker/name, decimals), single-recipient sends with automatic token selection, token change and dust/fee funding from XEC, mint batons protected from spending
- Chronik-backed UTXO lookup and tx broadcast
- Postgres instead of MongoDB

### Removed (vs legacy AbcPay/Copay)

- BTC, BCH, LTC, XPI, ETH, ERC-20 tokens
- Buy crypto, exchange, debit card, gift cards, WalletConnect
- Token minting/burning (transfers of standard SLP/ALP tokens are supported; GENESIS/MINT are not exposed)
- Mobile native builds (web-first; Capacitor can be added later)

## Quick Start

### Prerequisites

- **Node.js 26+** (enters Active LTS Oct 2026 — see `.nvmrc`)
- **pnpm 9+**
- **PostgreSQL 18** (Docker image in `docker-compose.yml`, or PGDG packages for native/cloud install)
- Docker (optional — for Postgres via Compose)

### Setup

```bash
# Start Postgres
docker compose up -d

# Install dependencies
pnpm install

# Build shared packages
pnpm build

# Push database schema
pnpm db:push

# Start dev servers (API + Web)
pnpm dev
```

- **Web UI**: http://localhost:5173
- **CWS API**: http://localhost:3232/cws/api (legacy alias `/bws/api`)

### Environment

Copy `.env.example` to `.env` and adjust Chronik URLs if needed.

### Runtime versions (pinned / target)

| Component | Version | Notes |
|-----------|---------|--------|
| Node.js | **26.x** (LTS from Oct 2026) | `.nvmrc`, `engines.node`; API runs under Node via `tsx` |
| PostgreSQL | **18** | `postgres:18-alpine` in Compose; PGDG 18 for cloud/native |
| React | **19.x** | Web UI |
| pnpm | **9.10.0** | `packageManager` field |

**PostgreSQL 18 vs 17:** We standardize on **18** for the longest support window (~2030) with minimal app changes — Drizzle migrations are unchanged across PG major versions. If you have an existing local cluster at `~/.abcpay-pgdata` from Postgres 16, remove that directory and re-run `bash scripts/setup-postgres.sh` (or `docker compose down -v` for Compose volumes).

## API Endpoints (BWS-compatible)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/v2/wallets/` | Create wallet |
| POST | `/v1/wallets/:id/copayers/` | Join multisig wallet |
| GET | `/v3/wallets/` | Get wallet info |
| POST | `/v3/addresses/` | Register address |
| GET | `/v1/balance/` | Wallet balance |
| GET | `/v1/utxos/` | List UTXOs |
| POST | `/v3/txproposals/` | Create tx proposal |
| POST | `/v1/txproposals/:id/signatures/` | Sign proposal |
| POST | `/v1/txproposals/:id/broadcast/` | Broadcast signed tx |
| POST | `/v1/broadcast_raw/` | Raw tx broadcast |
| GET | `/v1/feelevels/` | Fee estimation |
| GET | `/v3/fiatrates/:code/` | Fiat rates |
| GET | `/v1/notifications/` | Live wallet events (SSE, signed like every other route) |

## Multisig Flow

1. Creator makes a shared wallet (e.g. 2-of-3) on the Create Wallet page
2. Creator shares the Wallet ID with copayers
3. Copayers join via Join Wallet page
4. Any copayer creates a tx proposal → others sign → broadcast when m signatures reached

## Web integrity

GitHub publishes a SHA-256 manifest of each `main` web build. Compare that manifest with the files served by `https://v2.abcpay.cash` to detect a host that is serving different code from the public source. See [`docs/web-integrity.md`](docs/web-integrity.md).

## Design docs

The L2 wallet-service roadmap (client verification, PSBT, encrypted envelopes, PayJoin)
is specified in [`docs/design/`](docs/design/README.md).

## Roadmap

- [x] Real HD key derivation via `@bcpros/crypto-wallet-core` + `@bcpros/bitcore-mnemonic`
- [x] Receive flow with QR code and address generation
- [x] BWS-compatible request signature auth (`x-identity` / `x-signature`)
- [x] CoinGecko fiat rates
- [x] BWC-compatible API responses (`/v2/wallets/`, `/v4/addresses/`, etc.)
- [x] Full send flow with tx building and signing
- [x] Live wallet notifications over SSE for tx proposals
- [x] SLP and ALP token tiles + transfer flow
- [ ] Token-aware history entries and receive notifications (token receives currently surface as dust-XEC activity)
- [ ] Capacitor mobile wrapper

## Related Repos

- [AbcPay (legacy)](https://github.com/bcProFoundation/AbcPay) — Angular/Ionic frontend
- [Bitcore (legacy BWS)](https://github.com/bcProFoundation/bitcore) — MongoDB-based BWS
