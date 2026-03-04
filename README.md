# Cloudflare Workers: Meta Lead Ads → Mailjet → Double Opt-In (DOI) (Demo)

This repository contains a **two-Worker** Cloudflare setup demonstrating a production-grade pattern for:
- Receiving **Meta Lead Ads webhooks**
- Fetching lead details via the **Meta Graph API**
- Upserting the lead into a **Mailjet “pre-DOI” list** with contact properties
- Triggering a **Double Opt-In** email through a second Worker
- Confirming the subscription and moving the contact into a **final Mailjet list**
- Writing **daily funnel stats** into Cloudflare KV

> Notes:
> - This is a **sanitized demo** (no client identifiers, no real secrets, no real domains).
> - All secrets must be configured via Cloudflare Worker variables.

## Architecture

**Worker 1: `predoi`**
- Endpoint: `GET/POST /fb` for Meta webhook verification & delivery
- Optional signature verification: `ENABLE_FB_SIG=1` + `FB_APP_SECRET`
- Allowlist: `PAGE_ID_ALLOWLIST`
- Mailjet: addforce to pre-DOI list + set contact properties
- Triggers DOI worker via **service binding** (`DOI_SVC`) or fallback URL (`DOI_FALLBACK_URL`)
- Writes KV counters into `STATS` (per day, project, optional country)

**Worker 2: `doi-confirm`**
- Endpoint: `POST /send-doi` (protected with `x-doi-key`)
- Creates token record in `DOI_TOKENS` KV (TTL)
- Idempotency lock in `DOI_SENT` KV
- Sends DOI email via Mailjet template (`DOI_TEMPLATE_ID`)
- Endpoint: `GET /confirm?t=...&lang=...`
  - Adds contact to final list (`NEWLEAF_GLOBAL_LIST_ID`)
  - Removes contact from pre-DOI list (`MAILJET_PRE_DOI_LIST_ID`)
  - Writes confirmation properties (e.g., `doi_confirmed_at`)
  - Updates `STATS` funnel counters

## KV bindings
- `STATS` — daily metrics
- `META_PROJECTS` — optional allowlist (Worker 1)
- `DOI_TOKENS` — DOI token store (Worker 2)
- `DOI_SENT` — idempotency lock (Worker 2)

## Local setup (recommended flow)
1. Create two Workers (or use Wrangler).
2. Create KV namespaces and bind them according to `wrangler.toml`.
3. Add environment variables using the `.env.example` files (values are placeholders).
4. Deploy `doi-confirm` first.
5. Deploy `predoi` and connect the service binding `DOI_SVC` to `doi-confirm`.

## Endpoints
**predoi**
- `GET /health`
- `GET /status`
- `GET /fb` (Meta verify)
- `POST /fb` (Meta events)

**doi-confirm**
- `POST /send-doi` (internal; requires `x-doi-key`)
- `GET /confirm` (public landing)
- `POST /lock-clear` (debug; requires `TEST_UNLOCK_KEY`)

## Security notes
- Never commit secrets to GitHub.
- Use Meta signature verification in production (`ENABLE_FB_SIG=1`).
- Use allowlists to drop unexpected `page_id` sources.
- Use KV idempotency locks to avoid duplicate DOI sends.

## What this demo showcases
- Event-driven serverless architecture on Cloudflare Workers
- Secure webhook handling (verification + optional signature)
- External API integrations (Meta Graph, Mailjet)
- Idempotent workflows with KV-based locks
- Simple operational metrics in KV