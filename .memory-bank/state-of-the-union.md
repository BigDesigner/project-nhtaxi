# State of the Union: NH Taxi

2026-12-03 · Project restart report · Local baseline `main` at `6c3644a`

For the December 4 code changes and validation, see the
[release hardening report](audits/release-hardening-2026-12-04.md).

The core taxi application has shipped to web and API. Field acceptance and the move away from the public OSRM demo are still open. The Google Maps migration is on hold under the owner's zero-cost requirement.

## Tech Stack & Architecture

| Category | Details |
|---|---|
| Product | GNN LLC's single-market taxi dispatch in North Conway, New Hampshire. Passengers pay drivers in cash. Drivers pay rent for app time and commission on GNN-referred jobs. |
| App | One Flutter app for passenger, driver and office roles. Web/PWA is deployed. Android has a verified debug build. |
| Backend | Hono/TypeScript on Cloudflare Workers, D1 with Drizzle, private R2 storage, and Durable Objects for dispatch alarms and WebSocket positions. |
| Maps | The current repository uses OSM tiles, Nominatim and the public OSRM demo. Device GPS and recorded breadcrumbs are independent of road-distance pricing. |

## Critical Boundaries

- Use real road distance to price a trip. Return 503 when pricing cannot be computed.
- Use one D1 `db.batch` for all-or-nothing writes and guard each financial transition against concurrent requests. Commission follows `referralSource`.
- Keep credentials and database exports out of the public repository and CI artifacts. API routes must never grant admin rights.

## Active Session Context

- **Completed and deployed.** Role-based accounts, driver verification, booking and preferred-driver dispatch, office assignment, fare estimates, trip status and history, ratings, rent and referral commission, GPS breadcrumb recording and path checks, and CSV/PDF financial reporting. NH Taxi branding, app icons and offline PDF fonts are in place. See the [verified worklog](changelog/verified-worklog.md).
- **Last verified release.** The October 27 maintenance updated dependencies and CI, hardened request handling, and removed public SQL exports. The full and production npm audits reported zero known advisories at that time. TypeScript and Flutter analysis passed, as did 209 backend tests and 105 Flutter tests. API and web deploys passed on `e0ea4b3`. Live checks reached API health/OpenAPI and the canonical web host. Android verification covered a debug build. See the [maintenance evidence](audits/maintenance-2026-10-27.md).
- **Current checkout.** One worktree, zero commits ahead or behind the locally known `origin/main`. The follow-up commit `6c3644a` records deployment evidence. The Google plan, handoff edit and prior audit files were already local-only when this report began. No fresh remote fetch, deployment probe, build or test run was performed for this report.

### Incomplete or awaiting evidence

| Area | Remaining work |
|---|---|
| Field acceptance | Run a real Android driver and passenger through booking, live GPS and reconnect, and complete a referral with an approved driver. Check office views and PDF/CSV export on a device. Release signing and an iOS project remain open. |
| Push and email | Push has backend and token lifecycle scaffolding. Firebase project setup, Flutter Messaging integration, Worker configuration and real-device delivery verification remain. Brevo email hooks exist. Confirm delivery in a real inbox, because older notes and the latest handoff differ on configuration. |
| Money and routing | Public OSRM remains configured. The Google plan review identified possible duplicate financial effects and a path that can close an unpriced driver referral. These are code-review findings. Verify and address them before changing the pricing provider. |
| Operational hardening | Durable HTTP authentication throttling and longer private encrypted backups remain open. The last verified recovery setup used D1 Time Travel with a seven-day Free plan window. Office address and tax details for report headers remain optional inputs. |

### Planned or deferred

- **Maps and routing.** The [Google Maps proposal](../.tasks/implementation_plan.md) is on hold. Evaluate free options with no automatic overage charges. External map links remain eligible for navigation.
- **Trackcar.** The separate [legacy cutover](adr/0010-trackcar-cutover-and-domain-topology.md) is pending. Run both systems with real drivers before retiring Trackcar, changing legacy subdomains or cancelling the VPS.
- **Backlog.** In-app card payments are postponed indefinitely. Scheduled or triggered report emails need a design decision. Multi-city pricing and service boundaries are deferred under the single-market model. Major Flutter and TypeScript dependency upgrades were held for separate compatibility checks.

### Next immediate steps

1. On resumption, refresh Git and verify the current API/web baseline. Run the device checks for booking, GPS and referral completion.
2. Keep the public OSRM demo while the company evaluates fixed or job-specific fares. Revisit the need for automatic road distance and zero-cost provider options once the fare rules are agreed.

[Handoff](../.tasks/handoff.md) · [Backlog](../.tasks/pipeline.md)
