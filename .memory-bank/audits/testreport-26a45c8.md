# Worker CPU validation

**Date** 2026-12-04. **Base** `26a45c8`. **Candidate** local branch `codex/worker-cpu`.

## Scheduled handler

The 15-minute trigger invokes `closeStaleSessions`. The reported D1 SELECT matches its baseline projection and join. A session becomes stale after more than 60 minutes since the later of `started_at` and the driver's GPS `last_seen`. The sweep closes the session at that activity time, charges the global usage rate from `pricing_config`, and sets the driver's profile to `OFFLINE`. Billing and session reports read the closure, and the driver directory and dispatch use the profile status. The handler sends no notifications.

The trigger runs 96 times a UTC day, or 288 times in the supplied three-day interval. Increasing the interval would delay the offline status that dispatch and the directory rely on, so the owner approved keeping 15 minutes.

## Changes under test

- The candidate check stops after finding one stale session and skips pricing and writes when there is none. SQLite's plan changes from a scan of `driver_sessions` plus a driver primary-key lookup to a profile scan plus a seek into `idx_driver_sessions_driver_open (driver_id, ended_at)`. The two updates seek into the profile and session primary keys. The existing indexes cover these paths.
- D1 applies both set-based updates in one batch and reevaluates the cutoff within that batch. It computes charges from the last known activity, preserves rounded minutes, and keeps a session open if a heartbeat arrives before the writes. The scheduled handler sends one D1 request when nothing is stale and two when some sessions are stale. The old handler sent up to `2 + 2 × stale sessions` when any session was open.
- The OpenAPI response caches the serialized document on its first use in each isolate. Baseline and candidate returned HTTP 200, the same content type, and the same SHA-256 response digest. Both versions ran the authenticated routes through actual Hono and local D1.
- Workerd's V8 profiles showed Drizzle rebuilding relational metadata on authenticated requests. The client now initializes without that metadata. The workspace's queries pass tables explicitly. PBKDF2 accounted for most of the local login CPU, and its work factor stayed at 100,000 iterations.

## Execution dashboard

| Test type | Framework | Baseline passed | Candidate passed | Candidate failed | Candidate skipped |
| --- | --- | ---: | ---: | ---: | ---: |
| Unit and integration | Vitest and local Workerd/D1 | 212 | 214 | 0 | 0 |
| Unit and widget | Flutter test | — | 107 | 0 | 0 |

Workspace TypeScript, Flutter analysis and the Wrangler dry-run bundle passed. Line and branch coverage were unmeasured because the existing suites ran without coverage instrumentation.

The D1 scenarios cover stored charges, minute rounding, the exact cutoff, a missing heartbeat, and a heartbeat before the batch starts. The standard Windows sandbox blocked test database initialization. The suites ran successfully after enabling access for the same isolated local test harness. Browser end-to-end and real external integrations were outside the CPU check.

## CPU measurements

The supplied Cloudflare report for December 1–3 UTC showed 382 Worker requests and zero errors, with overall Worker CPU p50 of 4.98 ms and p99 of 16.63 ms. The scheduled average was 5.76 ms and maximum was 16.63 ms. HTTP-only quantiles need invocation-type filtering. The D1 report's 116 ms is database-side time for the reported SQL.

The following estimates use Workerd's V8 inspector on one local Windows host. Each row is based on 100 invocations per version after five warm-ups, with the isolate's idle samples excluded. The fixture used 20 drivers and 6,000 closed historical sessions in disposable local D1. Local V8 sampling and Cloudflare edge invocation metrics use different instrumentation. Each OpenAPI measurement used a warm isolate.

| Scenario | Before p50 ms | After p50 ms | Before p99 ms | After p99 ms | Before max ms | After max ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| GET /api/healthz | 1.66 | 1.68 | 4.49 | 2.50 | 7.17 | 5.53 |
| GET /api/openapi.json | 6.81 | 1.74 | 10.94 | 2.31 | 11.66 | 3.26 |
| GET /api/auth/me | 2.22 | 1.99 | 4.22 | 4.99 | 8.35 | 8.39 |
| GET /api/drivers, 20 visible drivers | 1.88 | 1.95 | 5.09 | 3.90 | 6.41 | 4.20 |
| POST /api/auth/login, valid credentials | 43.81 | 43.59 | 47.82 | 49.75 | 48.04 | 54.34 |
| Cron, 20 fresh sessions | 2.23 | 2.27 | 5.31 | 7.06 | 7.72 | 7.40 |
| Cron, 2 stale sessions | 10.80 | 3.51 | 17.49 | 6.34 | 20.00 | 6.58 |
| Cron, 20 stale sessions | 63.09 | 3.44 | 110.77 | 10.14 | 117.91 | 10.19 |

Small shifts in the lightly loaded HTTP cases were mixed. The OpenAPI generator disappeared from warm request profiles. The 20-session sweep's local maximum remained above 10 ms. The live HTTP p99 and scheduled maximum require Cloudflare measurements after an approved release. The local Wrangler session was expired and the dashboard required sign-in.

## Release status

The candidate is local and uncommitted. Production approval is pending. The change requires no schema migration. The standard `main` deployment workflow invokes D1 migrations, so use a Worker-only release path unless the owner approves that deployment step.

Suggested commit message is `Reduce Worker CPU for session sweeps and API setup`. The intended files are `apps/api/src/app.ts`, `apps/api/src/lib/driver-sessions.ts`, `apps/api/src/lib/driver-sessions.test.ts`, `packages/db/src/client.ts`, and this report.
