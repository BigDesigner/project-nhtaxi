# Google Maps migration implementation plan

- Date: 2026-10-31
- Re-reviewed: 2026-12-03 against local HEAD `6c3644a`, published SDK requirements, Google pricing and service policies.
- Status: On hold under the owner's zero-cost requirement. Retained as a historical technical review.
- Original proposal: Replace OSM tiles, Nominatim and OSRM with Google services throughout NH Taxi. Expected maximum initial traffic: 30–40 trips/day.
- Repository baseline: local `main` at `6c3644a3508b3fb228d0025cbfbd356881c2ad3b`; re-fetch and record exact HEAD before implementation. Two pre-existing untracked audit files must remain untouched.
- Review method: parent review plus two independently delegated read-only reviews: `/root/google_backend_review` and `/root/google_client_review`, followed by cross-check of their findings.
- No application source, dependencies, infrastructure, secrets, billing settings, database rows or deployments changed during this planning task.

## 1. Decision and scope

### Current owner requirement

On 2026-12-04 the owner chose to retain the public OSRM demo while the company
considers fixed or job-specific fares. Provider changes and self-hosted OSRM
are deferred. The existing road-distance pricing behavior remains in effect.
Revisit whether the agreed fare model needs automatic road-distance pricing
before selecting a replacement.

Provider-independent work completed on December 4 is tracked in the
[release hardening report](../.memory-bank/audits/release-hardening-2026-12-04.md).

Map, search, and routing changes must have zero incremental cost for NH Taxi. An expected zero bill within a free allowance is insufficient if the service automatically bills overages. Accept a hosted free tier only when charges cannot accrue under the selected plan and excess usage is rejected or paused. Verify commercial use, attribution, route-distance retention for financial records, and actual quota-exhaustion behavior before selection. An option that requires paid hosting or any paid add-on fails the same requirement.

Keep external Google Maps or Apple Maps links eligible for driver directions. Compare production-suitable free options separately for authoritative road distance, embedded maps, and address lookup. Preserve real-road pricing and a clear 503 if pricing cannot be computed. If no candidate satisfies the cost and operational requirements, leave provider selection open for the owner rather than activating metered billing. The Google Platform implementation and cutover steps below are on hold.

### Driver tracking acceptance

Keep the active-trip screen, live position and pickup/dropoff actions in NH Taxi. Treat external navigation as optional and keep it out of the default flow until a physical Android pilot proves tracking and recovery while another app is foregrounded. Test screen lock, battery saver, network loss and return from another app for the in-app flow as well. The current timer-based recorder buffers in memory and clears the buffer on stop. Evaluate native location collection during active trips and a durable local upload queue under the zero-cost requirement. Report stale positions and gaps explicitly. Background PWA tracking is outside the dependable driver workflow.

Record driver-confirmed pickup and dropoff as separate events with fresh device position, accuracy and capture time. Preserve booked pins separately. Retain the confirmed fix through upload retries, and flag events without a usable fix for review. Periodic GPS samples and proximity can indicate where the car went. Only an explicit confirmation records when a passenger got in or out. Preserve the existing real-road fare policy.

Proceed in stages, conditional on the release gates below. A full Google migration is technically feasible; it is not a routing hostname or tile URL replacement.

Target architecture:

```text
Flutter Web / Android
  Google Maps SDK: map display, own GPS markers and recorded breadcrumb lines
  Existing Geolocator: device position and permission handling
  Existing authenticated WebSocket: live driver positions
       |
       | existing authenticated NH Taxi API + narrow new search endpoints
       v
Cloudflare Worker (Hono)
  Google Places API (New): predictions and selected-place details
  Google Geocoding API: best-effort coordinate-to-address labels
  Google Routes API: authoritative road distance for fare calculation
  Durable abuse/budget controls, timeouts, idempotent financial mutations
       |
       v
D1 / Durable Objects / R2: existing platform, with approved provenance/retention rules
```

Current delivery targets are **web/PWA and Android**. There is no iOS project in the repository. Preserve future iOS compatibility in abstractions, but do not add an iOS project or claim an iOS release as part of this migration. Do not add Google Fleet Engine, Navigation SDK, Roads, Matrix, Geolocation API or live traffic simply because Google offers them.

Keep the passenger/driver/admin app, authentication, cash payments, rent, referral-based commission, dispatch policy and independent GPS evidence. Cloudflare remains the host; no Google server or new monthly-base-cost infrastructure is required by this design. Google usage remains metered, not guaranteed free.

## 2. Verified inventory and evidence

### Seven map surfaces

Paths below are relative to `apps/mobile/lib/`.

| Surface | File | Required parity |
| --- | --- | --- |
| Booking | `features/passenger/booking/booking_screen.dart` | Pickup/destination markers; camera fit; pickup GPS; pin confirmation; preferred driver |
| Pin picker | `features/passenger/booking/pin_picker_screen.dart` | Fixed center pin; camera-idle lookup; confirmation matches the exact current pin |
| Driver discovery | `features/passenger/drivers/drivers_screen.dart` | Tappable drivers; selection sheet; empty-fleet map; refresh |
| Active trip | `features/passenger/active_trip_screen.dart` | First-position centering; live car; preserve subsequent passenger pan/zoom |
| Driver job | `features/driver/driver_job_screen.dart` | Reference map; nullable destination; external navigation |
| Admin fleet | `features/admin/admin_fleet_map_tab.dart` | Status/name markers; live positions; no map recreation per update |
| Admin trip evidence | `features/admin/admin_trip_path_screen.dart` | Device-time-ordered breadcrumb polyline; endpoints; empty/one-point bounds |

Also inspect `widgets/car_marker.dart`, `widgets/map_markers.dart`, `core/location_service.dart`, `core/live_driver_position.dart`, `models/directory_driver.dart`, `features/passenger/drivers/drivers_controller.dart`, `core/geocoding.dart`, booking/referral controllers and corresponding tests.

### All five server routing callers

| File/function area | Required behavior |
| --- | --- |
| `apps/api/src/routes/trips.ts`: passenger creation | Server calculates distance and price; no client-supplied fare |
| Same file: `/estimate` | Preview only; stale results cannot enable booking for different endpoints |
| Same file: `TRIP_STARTED` with newly supplied destination | Admin-assigned job priced when destination becomes known |
| `apps/api/src/routes/admin.ts`: trip assignment | Known destination priced before an atomic conditional driver claim |
| `apps/api/src/routes/referral_trips.ts`: completion | Actual independently captured pickup/dropoff; exactly-once charge/debt |

Common code is `apps/api/src/lib/routing.ts` and `lib/fare.ts`. Other consumers include `lib/trip-emails.ts`, reports, audit metadata, `packages/db/src/schema/trips.ts`, shared contract schemas and hand-written Flutter models.

### Existing implementation risks exposed by this migration

These are source-evidenced failure paths, not assertions of observed production incidents:

1. `routing.ts` caches distance for 30 days. Trip rows, audit logs, emails and exports retain route/address data beyond a single request.
2. Passenger/admin trip creation has sequential writes; admin driver availability is checked before a network wait and then changed unconditionally.
3. Referral completion checks status before routing, then performs an unconditional final trip update. A batch alone does not prevent two concurrent requests from both writing payments/commission and incrementing trip counts.
4. `features/driver/referral_controller.dart::complete` captures fresh GPS on every retry and stops the recorder before POST. A provider failure followed by a retry from another position can change the billed destination.
5. Search results and fare previews lack complete stale-response guards. Pin picker confirmation can race its current reverse lookup.
6. Android main manifest has no explicit network/location permissions; debug/profile add INTERNET. Plugin manifest contributions and the merged release manifest must be inspected before deciding which explicit permissions are missing.
7. Current CI Worker preview uses production bindings from `wrangler.toml`; a preview URL is not an isolated environment.
8. Default Flutter API URL is production. A test build without an explicit target can write production.
9. Web/API deploy independently; old PWA and installed APK clients continue using OSM/Nominatim after server changes unless compatibility is addressed.

## 3. Hard release gates

Every gate needs evidence, an owner and an explicit pass/fail record. An implementation-plan approval does not automatically approve spending, legal interpretations, secret creation or production cutover.

### G1 — Data retention and Google terms

Do not copy current 30-day OSRM distance caching to Google. Google's Routes terms explicitly permit certain coordinate caching; this is not blanket permission to retain distance responses. Place IDs have a specific storage exception. The Geocoding API has a separate end-user-scoped retention exception; do not transfer it to Places or Routes by assumption.

Create a field-by-field data policy before connecting Google to money:

| Data | Plan requirement |
| --- | --- |
| Device GPS, device breadcrumb timestamps | Independent customer/driver data; keep existing access controls and retention policy; preserve provenance |
| Typed address / user-selected map point | Record real origin; confirming a Google suggestion does not automatically remove its provider restrictions |
| Google prediction/detail/reverse result | Define permitted retention, refresh/deletion, display, attribution and export rules for its specific API |
| Place ID | May be retained under the documented exception; store provenance and refresh strategy as appropriate |
| Google route distance/duration/polyline | No reusable or persistent cache without applicable documented permission; returned distance is not automatically a permanent accounting field |
| Fare cents, commission/rent, receipts and financial evidence | Preserve accounting integrity; establish permission/design for underlying Google-derived evidence and copies in logs, exports, backups and emails |

Gate passes only when official applicable terms clearly cover the actual design, or Google provides sufficiently clear written clarification/licensing for unresolved retention and billing use. Archive the public references and the non-sensitive decision. If support is needed, prepare exact questions; do not message Google without the user's authorization. No assumption that all records become unrestricted because a user tapped Confirm. No deleting historical finances or substituting made-up distances to get around a retention issue.

If permission requires provenance/expiry columns or response changes, specify them and their report/UI consequences before schema edits. No blanket 31-day deletion of trip/accounting rows. An unresolved material retention conflict means **no production cutover**, even if map demos work.

Assess the actual rider → driver → office → report recipients for each field. Non-EEA Geocoding §6.3.2 limits its end-user exception to isolated use for the originating user. Places separately describes a transaction-specific exception for a selected street address that the user could have entered accurately in full. It does not extend to POI searches, the suggestion list, Place Details coordinates or route mileage. Record the applicable agreement and evidence for each intended use. Include the passenger-facing driver directory in the review of general §3.2.3(d). [Service terms](https://cloud.google.com/maps-platform/terms/maps-service-terms) · [Autocomplete address policy](https://developers.google.com/maps/documentation/places/web-service/policies#autocomplete_for_end_user_addresses) · [General terms](https://cloud.google.com/maps-platform/terms)

Review the applicable location-consent provisions before testing with real people. For the non-EEA agreement, §4.4(c) covers prior notice and express, revocable consent. Map where the phone captures, stores and transmits location. Test declining consent and revoking it during a shift. Stop future capture and transmission after withdrawal, remove stale live markers according to the approved policy, and keep the office contact and pending-trip recovery accessible. [Google Maps Platform terms](https://cloud.google.com/maps-platform/terms)

### G2 — Credentials and owner-controlled Google setup

- Confirm the actual business billing-account jurisdiction and applicable Google agreement; do not infer it from the chat timezone.
- User enables billing and only the required APIs; prepare exact Console instructions without requesting credentials in chat.
- Separate production web, local/staging web, Android test/release and backend credentials. Do not reuse Firebase credentials.
- Browser and Android map keys are extractable client identifiers by design. Restrict them by exact approved website origins or `com.nhtaxi.app` + real certificate SHA-1, and by the specific SDK/API. Do not claim they can be hidden in a compiled app.
- Server credentials stay in Worker secrets, never Flutter/HTML, screenshots, URLs in logs, CI artifacts or repository files.
- Ordinary Cloudflare Workers do not give this project a dedicated fixed egress IP. Do not allowlist broad Cloudflare IP ranges or pretend browser referrer rules secure backend calls.
- Prefer verifying dedicated least-privilege service-account OAuth for supported Routes/Places calls. If an API-restricted backend key is used instead, explicitly review the lack of fixed-IP application restriction, protect it with secret storage and a narrow authenticated backend, and test rejection on non-allowed APIs. Geocoding authentication must be verified separately; do not assume every Maps API supports the same OAuth mode.
- OAuth implementation, if selected, uses Web Crypto/fetch, bounded token lifetime, renewal/concurrency tests and a new dedicated principal; no Node-only SDK in the Worker and no Owner/Editor role by convenience.
- GitHub-hosted debug keystores are not stable identities. Establish a protected stable test-signing identity or an explicit per-artifact fingerprint-registration process. Never remove Android restrictions to make a test build work. Existing debug-signed release configuration is not store-ready signing.

### G3 — Isolated validation environment

Use a dedicated staging Worker, D1, DO deployment namespaces, R2 bucket and authentication/encryption configuration. Use synthetic accounts and data; disable real Brevo/FCM. Verify actual deployed resource IDs and targets. Do not run credentials-enabled migration experiments using the current production-bound preview job.

Use separate staging Google credentials with small quotas; verify account-level shared usage/free allowances rather than assuming each new project creates another free allowance. Assign only approved exact hostnames. Never allow `*.pages.dev` or repoint legacy `app.nhtaxi.com`/`tracker.nhtaxi.com` (ADR 0010). CI staging builds must explicitly set `API_BASE_URL`; a missing target must fail that job instead of silently using production.

Explicitly configure the staging frontend origin in API CORS. Current `app.ts` chooses either production origins or localhost; a new API URL alone is insufficient. Allow/test the selected version/capability header in preflight as well as existing auth headers. Verify `LocationSocket` uses the staging WebSocket URL derived from the staging `API_BASE_URL`, not a production socket.

Check Cloudflare account free resource/operation limits before provisioning. No paid-plan upgrade is implicit.

### G4 — Financial atomicity and retry safety

Before Google-backed bookings, define and test mutation ownership/idempotency for passenger create, admin assign and referral complete. A client idempotency key must be scoped to actor, operation and immutable payload; reject same-key/different-payload reuse. Lost success responses must be recoverable by fetching the committed outcome.

Include referral opening, deferred-price admin job start and ordinary completion in the same state-transition review. Referral opening currently inserts the trip before batching its event and driver update. The general trip-status handler can reach completion for a driver referral opened without a fare. Give each trip exactly one valid completion workflow. Reject unpriced referral completion through the ordinary status handler before any effects, and keep ordinary priced jobs (including commission-bearing jobs) on their existing fare. Guard deferred-price starts and ordinary completions against competing transitions. Start-related payments, completion-related counts, events and commission must each commit once. Trigger post-commit notifications only for the winning transition.

Use a single D1 `db.batch` for each all-or-nothing financial transition, with a conditional mutation/operation ownership mechanism guarding **every dependent write**. A final `WHERE status=...` is insufficient if earlier inserts/driver increments can still run. Include single-active-trip enforcement, conditional AVAILABLE driver claiming and exactly-once payment/commission/trip-count effects. The concrete additive operation-ledger/token/index design requires a small reviewed SQL/state diagram before implementation.

Inspect existing duplicate counts before any new unique index; do not dump rows/PII into public logs. Prefer new columns/tables/indexes over table rebuilds. Use Drizzle generation, seeded local migration checks and remote staging smoke; production migration requires a recoverable D1 point and verified Time Travel window (ADR 0011).

For referral dropoff, capture independent GPS **once** when the driver confirms the actual dropoff. Retain the pending intent and idempotency key securely across timeout/retry/app restart, scoped to the authenticated driver/trip. Do not silently recapture GPS after the car moves. Reconcile server state after a lost response. Recording must stop at actual dropoff without inventing later passenger breadcrumbs; pending pricing/completion and driver status must be clearly reconciled, not simply left with a stopped recorder and an unexplained active job. No automatic zero fare or manual price override is added.

### G5 — Current/stale client compatibility

Introduce a tested update/capability handshake while the old providers remain active. A version/capability header is a compatibility mechanism, **not** authentication or key-abuse protection. Publish a useful update path; test genuinely old clients that do not understand new errors.

Before switching Google on, ensure no active trip will require a blocked old client: briefly freeze new trip creation (including admin/referral creation), allow old in-progress location/status/completion operations, drain/reconcile all active statuses and unpriced referrals, and verify office access. Do not force an update or logout while a passenger is aboard.

Provider epoch/admission state must have a shared durable source, not only per-isolate cache or build flags. Each admitted mutation captures its epoch/admission token; its guarded D1 commit must still be authorized for that epoch. The cutover barrier drains or safely rejects **in-flight pre-freeze mutations**, including requests already waiting on Google, as well as checking active-trip rows. A zero-row snapshot alone is not proof of quiescence. No late admin/create request may commit across the switch or leave partial side effects.

After cutover, unsupported map-bearing clients must not consume new Google content through trip list/detail, estimates, assignment, referral completion, detailed earnings/reports or export surfaces. Keep content-free auth/logout/support/profile/balance/cash totals available where their actual responses permit it. Do not replace required address fields with fake placeholders to preserve an old schema. The precise endpoint matrix and update UX are a phase deliverable.

## 4. Service and monetary behavior

### Routes

- Use Compute Routes with explicit DRIVE, `TRAFFIC_UNAWARE`, no alternatives/traffic/toll features and a minimal field mask, initially `routes.distanceMeters` only.
- Preserve existing route-distance fare model, metres / 1609.344, two-decimal mile rounding and integer-cent calculation. Google selects its own route; do not demand identical OSRM mileage or silently change the rate card.
- `TRAFFIC_UNAWARE` does not account for current closures/traffic. Review road suitability and seasonal/mountain routes; do not promise Google consumer-app traffic behavior at Essentials settings.
- Server controls host, method, fields and routing options; no arbitrary Google URL, payload or field-mask proxy.
- Validate response schema, finite nonnegative metres, empty/malformed routes, unrealistic/wrongly snapped endpoints, same-point behavior and units. Distinguish unreachable route from wrong configuration/provider outage without leaking raw Google error bodies.
- Bound upstream timeouts. No unbounded retry loop; any retry reserves/counts usage and must not replay financial writes.
- Preserve 503 fail-closed pricing: no haversine/factor, OSRM or another provider fallback. Missing configuration, 403/429/5xx and timeouts cannot create payment/debt or return a guessed fare.
- Existing ordinary trips finish using their committed fare estimate; do not call Google on each status/GPS update or reprice already-booked/historical trips at deployment.

### Preview versus booking

Current preview and booking each calculate distance/price; no durable price-lock contract exists. The initial migration must not quietly add long-lived signed Google result caches or claim a price guarantee.

Use the actual passenger display as the baseline. `core/fare_range.dart` shows the expected fare in cents plus a detour ceiling rounded up to a whole currency unit after adding 10%. ADR 0004's symmetric-band wording is stale. For Phase 0 the recommended rule is to ask again whenever the displayed expected fare or currency changes. The detour ceiling is explanatory copy, not consent to a higher booking price. Confirm the rule before implementing it, cover rounding boundaries and keep the committed cents independent of display rounding.

Invalidate stale previews when either endpoint changes. At booking, identify the acknowledged endpoints, expected cents, currency and pricing version. The server recomputes the current fare. When the agreed reconfirmation rule triggers, return a stable 409 with the refreshed display before creating a trip, payment or driver claim. Let the passenger explicitly accept it and atomically record the accepted server calculation on successful creation. Any future quote-reuse or expiry contract requires its own G1 review.

### Search and reverse geocoding

- Authenticated narrow NH Taxi endpoints for predictions, selected-place resolution and reverse labels. Shared Zod request/response schemas; hand-written Flutter models kept in sync.
- Minimum query length, debounce, cancellation/generation checks, bounded input/result sizes and server RBAC/body limits. Default North Conway bias, not a hard geographical restriction that hides Boston Logan or Portland.
- Places predictions do not already contain everything Nominatim returns. Resolve the selected place once; request only location/address fields needed for Essentials. Fresh token per search interaction; propagate consistently, terminate on selection and discard on cancel. Do not use an extra-expensive field to make autocomplete appear free.
- Reverse geocode on settled pin position, not every camera movement; Confirm waits for or explicitly falls back for that exact snapshotted point. A late response cannot overwrite a newer point/address or loading state.
- GPS/manual pin remains usable when address lookup fails, using an independent coordinate label. Referral start must not depend on Places availability.
- Do not send names, phones, debt, commission or trip IDs to Google when only a query/coordinate is necessary. No raw search query or Google content in analytics/error logs.

## 5. Flutter implementation approach

First build a narrow shared map adapter and map-state test interface; do not rewrite the whole application's geographic domain. `latlong2` can remain as a provider-neutral math type until deliberately replaced and tested; its presence alone is not an OSM dependency.

Prove one vertical slice in staging before converting the other six screens:

1. Pin picker, search, camera readiness/disposal and one estimate flow.
2. Android and web markers with stable IDs, cached high-DPI assets, four cardinal headings and independently readable status indicators.
3. Flutter sheets/dialogs above the web map, with `pointer_interceptor` where required; verify taps cannot reach the map underneath.
4. Missing/invalid key, blocked Google scripts, slow SDK startup and no network: present useful map failure UI while keeping trip actions/support accessible.

Google JS readiness must not block the entire Flutter bootstrap indefinitely. Initialize maps with bounded/lazy loading so authentication, support, trip actions and public Terms/Privacy can still load when Google scripts fail.

The mobile workflow pins Flutter 3.44.6 and the recorded Dart SDK is 3.12.2. Both the original candidate 2.19.0 and the reviewed release 2.20.0 require Dart 3.13 and Flutter 3.47 or later. First evaluate 2.18.1 in isolation on the pinned toolchain. Verify the transitive Android/web plugins, release builds, supported Android devices and marker behavior before selecting it. If this fails, present a separately tested SDK upgrade with CI and rollback implications. No dependency version has been selected. [Package versions](https://pub.dev/packages/google_maps_flutter/versions) · [Plugin changelog](https://pub.dev/packages/google_maps_flutter/changelog)

Existing markers are Flutter widgets, not drop-in Google markers. Preserve car identity, heading, status and tap behavior using supported assets; do not regenerate bitmap markers on every GPS tick. Treat pulse animation as secondary and seek approval if visual simplification is needed. Do not use web-unsupported default marker hue or Android-only map options.

Maintain map/controller identity across ordinary Riverpod/WebSocket rebuilds; avoid forced camera recentering after the first relevant position. Handle zero/one/coincident points and a map not yet ready for camera operations.

Preserve Geolocator/device GPS, existing 10s position broadcasting and 30s breadcrumb sampling. Keep own breadcrumbs distinct from a Google suggested-route polyline; never use breadcrumb length for billing. No paid Google web-service call belongs in a GPS tick. External navigation uses encoded Google Maps URLs, not an embedded Navigation SDK.

## 6. Cost model and controls

The example rates were rechecked against global pay-as-you-go pricing on 2026-12-03. Count dispatched autocomplete requests, including requests whose response is discarded, rather than the number of suggestions returned in each response. Recheck at provisioning, record the exact SKU/fields and inspect provider usage after a bounded test.

| Usage scenario (30-day example) | Volume | Interpretation |
| --- | --- | --- |
| 30–40 trips/day × 2 route calls | 1,800–2,400 Routes queries | Under 10,000/month Essentials before retries, extra previews and admin/referral work |
| 40 trips/day × 2 address searches × 5 requests per search | 12,000 autocomplete requests | First 10,000 free; roughly $5.66 additional at $2.83/1,000, assuming all counted as Autocomplete Requests and no other usage |
| Same workload × 10 requests per search | 24,000 autocomplete requests | Roughly $39.62 beyond the 10,000 free tier under the same assumptions |
| 40 trips/day × 8 web map creations | 9,600 Dynamic Maps loads | Admin/passenger revisits can exceed the 10,000 free tier even when route usage is low |

Place Details, reverse Geocoding, abandoned searches, tests and other projects sharing billing can add separate SKU usage. Mobile map SDK billing differs from web; do not assume every native map update is a Dynamic Maps load. Session tokens do not make the first 12 Essentials autocomplete requests free. Do not count free quotas once per API key.

Before live release:

- User approves a target budget/alerts and acceptable quota-exhaustion behavior. No billing account, card, paid plan or budget is created silently.
- Record the actual available Google quota dimensions per API; docs differ and not every service offers a daily/monthly dollar cap. Budgets alert, they do not stop spending.
- Server-paid calls require durable per-user and aggregate admission controls, not process-local counters or CORS. Choose a minimal D1 atomic counter/reservation or existing-DO design and measure its own free-tier usage.
- Count attempted upstream calls/retries conservatively and separate purpose (preview/search/new booking/completion). Preserve an explicit completion reserve when new estimates/searches are curtailed; do not let address typing consume referral completion capacity.
- Opening an unpriced referral must atomically obtain a durable completion-capacity reservation with its creation/idempotency intent. One trip intent owns one reservation across isolates and retries; additional upstream attempts consume bounded reservations rather than silently multiplying calls. Do not open unlimited unpriced trips against an already exhausted completion pool. Define month-boundary/restart/abandonment handling and operator reconciliation; a reservation controls our usage admission, not Google's availability.
- Set configurable short-term and billing-period ceilings after staging measurements, including 31-day months and provider reset boundaries. Native/web map calls bypass the Worker, so server counters cannot enforce their complete spend; use supported provider restrictions/quotas and monitoring.
- Expose aggregate counters, provider status/latency and quota-near warnings to the operator without addresses, coordinates, keys or Google payloads. A Maps-specific kill switch must restrict new paid operations while preserving already committed trip/support/account flows.

An initial $0 run is plausible at low volume, but neither the plan nor the UI should promise a zero bill or uninterrupted service under a hard usage ceiling.

## 7. Platform, CI and public-repository controls

- Web: deterministic Google JS bootstrap readiness, documented script/security policy, restricted keys, exact hostnames and tested canonical-origin CORS. Include login, normal/deep-link reload, warm/cold PWA, mobile Safari and blocked-script cases.
- Android: verify explicit INTERNET and foreground coarse/fine permissions, runtime denied/denied-forever/location-disabled states and merged **release** manifest. Do not request background access merely for migration. Test minimum supported API and actual driver hardware.
- Separate test signing from release/store signing. Verify the installed certificate matches Google key restrictions; package name alone is insufficient.
- Rehearse an in-place Android update from a build actually distributed to drivers. Verify signing compatibility, increasing version code, retained login and pending-trip recovery. Where an installed APK has an incompatible signer, plan assisted re-enrollment after its active jobs are reconciled. A clean install only proves first installation.
- CI: credential-free fakes for unit/widget tests; strict Google network stubs in backend tests. Credentialed smoke runs only in a trusted protected environment, not arbitrary public/fork PR code. Fail release preparation on missing maps key or staging target; no apparent-success blank-map deployment.
- Inject client keys at build time through environment/generated ignored files; do not put actual key literals in tracked HTML, manifest, Dart, example files or documentation. Client artifacts are still inspectable; their protections are restrictions/quotas, not obfuscation.
- No server credential in APK/web output. Scan changed files, generated public artifacts and workflow logging paths. Avoid command echo/artifact upload of credentials or real trip fixtures.
- Update workflow path filters for new bootstrap/config/platform files. Existing shared root-lock triggers stay intact. Google key availability must not cause untrusted tests to request production access.

## 8. Contract, schema and documentation changes

Produce a small reviewed design before implementation of:

- New search/detail/reverse endpoints, request/result models and stable errors (400/401/403/409/426 if selected/429/503); normal cookie-auth calls remain CSRF-protected, Flutter remains Bearer authenticated.
- Client capability/update policy and provider epoch; do not grant roles through new endpoints.
- Mutation idempotency/ownership and any additive index/ledger fields required by G4.
- Provider/source/place-ID provenance and retention/report behavior required by G1. Do not presume that adding `provider=google` alone establishes permission.

No table rebuild unless separately justified and planned under ADR 0005. Keep parameterized queries, `db.batch`, UTC storage/ET reporting and integer cents. Historical rows remain historical; do not backfill them as Google or recompute their fares.

After approval, document the provider decision in the next available ADR (expected 0012; recheck numbering), link ADR 0004 without superseding real-road/fail-closed invariants, and amend related client/report decisions only where necessary. `.specs/constitution.md` and `.specs/boundary-conditions.md` remain read-only.

Replace OSM-specific privacy text with accurate Google data-sharing descriptions. Publish anonymous-access Terms/Privacy URLs with required Google links and attribution. In-app signup text alone is insufficient. Update contract `CURRENT_TERMS_VERSION` and Flutter `termsVersion` together; specify how existing users are notified/re-consent if required, rather than stamping them accepted. Existing signup-only acceptance is not a complete terms-update flow.

The G1 decision must also cover any Google-derived text/distance shown outside a map: history panels, report PDF/CSV, email and detailed earnings. Preserve required attribution in each permitted presentation medium, not only on map widgets.

## 9. Ordered execution phases and exit evidence

| Phase | Deliverables | Exit gate |
| --- | --- | --- |
| 0. Resolve design | G1 retention decision, G2 credential/IAM design, SDK/device floor, budget policy, schema/endpoint diagrams, current source/CI baseline | Written answers; no material policy or platform blocker hidden |
| 1. Prepare isolated stage | Separate resources/keys and synthetic data, explicit API targets, old-provider compatibility/update path, backend Google mocks | Verified resource identities; no production data/secret exposure |
| 2. Correct mutation/async boundaries | Atomic conditional create/assign/complete, stable pending dropoff, idempotency, stale search/pin/quote guards | Parallel/retry/offline tests prove invariants before provider cutover |
| 3. Google vertical slice | One map/pin/search/estimate flow, marker/web-overlay spike, fixed Essentials request | Real Google staging evidence on web and Android; measured SKU usage |
| 4. Complete parity | Remaining six screens, external navigation, provenance/retention implementation, reports/legal/public pages, keys/CI | Full acceptance matrix below; old app/update and policy gates pass |
| 5. Rehearse release | Matched API+web+APK release, migration/rollback rehearsal, PWA upgrade, quota/outage drill | Operator can support drivers; no unpriced/active trip can be stranded |
| 6. Controlled production cutover | Known release IDs, new-booking pause, drain, explicit go/no-go, client/provider epoch switch, limited live checks | Correct keys/domains/maps/prices/financial records; resume bookings |
| 7. Observe and retire | Observe one full operating shift including all roles; review per-SKU usage and failures; remove old-provider code/keys/config when safe | No legacy calls on supported clients, rollback/update obligations satisfied |

Do not delete old provider code at the start. A retained tagged legacy release is rollback material, not permission for automatic mixed-provider fallback. The final supported app has no OSM tiles, Nominatim lookup or OSRM billing dependency. Old installed binaries cannot be retroactively edited; enforce their supported lifecycle.

## 10. Release and rollback runbook

Before deployment, record hashes/artifact IDs, current provider epoch, schema migration state, private recovery instructions and D1 restore window. API/web deployments are independent today; add an explicit verified promotion sequence rather than assuming simultaneous GitHub jobs are atomic.

At cutover:

1. Confirm Google and required devices are working; compatible web/APK builds are available; office support and update flow are usable.
2. Pause new creation in every channel, not read-only profiles or ongoing trip actions.
3. Finish existing trips and reconcile pending referrals. Verify active rows and all admitted in-flight mutations have drained or been invalidated with a guarded commit. Postpone if the office cannot account for either count.
4. Verify the backward-compatible additive schema deployed before the bridge API/client rollout, including its remote migration smoke and recovery point. The freeze and commit guards must already be available before step 2. Rehearse this order against the actual deployment workflows.
5. Promote the matched client/config/backend release and provider epoch; enforce old-client content gates; verify admin access first.
6. Perform minimal approved end-to-end smoke with actual allowed test actors, then reopen booking.

Before any Google data is committed, a matched full legacy rollback is possible. After Google data exists, do **not** blindly restore OSM clients/maps while returning Google-derived trip details. Prefer a known-good Google-capable client/API rollback; otherwise stop new booking, preserve financial rows, serve only approved content-compatible views and repair forward. Never restore the entire DB to discard new trips/charges merely to undo application code. Every rollback branch must pass the same provenance/display-policy gate.

An outage during ordinary trip completion must not reprice the trip or require a live route fetch. Referral completion has a real upstream dependency: retain the independently captured dropoff and recoverable pending state, return a clear retry/support path and preserve reserved capacity. Do not call this zero-downtime completion while Google is unavailable.

## 11. Acceptance matrix

### Automated: backend/contracts/data

- All five routing callers; Google host/path/method/body/field masks; correct coordinate fields and metre/mile/cents rounding.
- Invalid key/configuration, 403, 429, 5xx, timeout, malformed/empty/negative/nonfinite distance, same point and unreachable/snap edge cases.
- No financial completion, driver release, debt/count mutation or success response on provider failure. Only explicitly designed pending-intent, usage-reservation and error bookkeeping may persist. Bounded retries do not multiply financial operations.
- Concurrent passenger bookings, two admins claiming one driver, duplicate/refired referral completion, lost committed response and same-idempotency-key/different-body reuse.
- A driver referral can close only after authoritative pricing. Exercise ordinary and dedicated completion workflows against the same synthetic job. Concurrent starts on an admin job with a deferred fare must create exactly one payment. Concurrent ordinary completions must record one trip count and the correct commission once.
- Driver moves after failed dropoff; app restarts; original endpoint and exactly-once money survive.
- Rate/budget counter concurrency, billing-period boundaries, completion reserve and kill-switch behavior.
- Historic and active pre-migration fares unchanged; referral commission snapshot/rent/cash/report tests remain intact.
- Provider provenance and permitted expiry after 31+ days across trip detail, reports, logs, mail and backups; no policy workaround by copying fields elsewhere.
- New endpoint auth/RBAC/CSRF/body-size/error/OpenAPI contract behavior; no arbitrary upstream proxy.
- Freeze while an admitted create/assign is waiting on Google; reject/reconcile its stale commit token without effects and prove the provider epoch cannot split across isolates.
- Unpriced referral admission with exhausted completion capacity, double start/reservation, restart/month-boundary recovery and bounded retry accounting.
- Update `test/stub-routing.ts` to recognize exact Google requests and fail unexpected network access; unit suites never call billable Google endpoints.

### Automated: Flutter/build

- Late search and quote responses, reset/dispose, close during lookup, rapid map move + Confirm, selected prediction details, abandoned/reused session token, failed reverse lookup with usable GPS.
- Current-endpoint quote required to submit; double submit protected; changed price reconfirmation.
- Camera readiness/disposal, stable marker identity and zero/one/coincident bounds; fake map adapter for widget tests.
- Snapshot/config tests prove no server key in frontend outputs, missing release config fails, stage targets cannot default to production.
- `pnpm install --frozen-lockfile`, workspace typecheck, backend Vitest, `flutter analyze`, `flutter test`, release web, Android debug and release-mode build checks. Actual store signing remains a separate prerequisite if distributing via store.
- Drizzle generation/seeded migration tests for any approved additive schema change; staging remote smoke.

### Real browser/device and bounded provider checks

- Seven-screen parity in Chrome and mobile Safari/PWA; Android emulator and a physical driver device including the chosen minimum OS.
- Visible attribution; four car headings/status contrast/tap targets; sheets/dialogs above web map with no click-through.
- Permissions denied/forever/disabled, weak GPS, slow/blocked SDK, wrong key, expired token, disallowed origin/certificate and correct origin/certificate.
- Live driver movement/reconnect without map recreation or paid route/geocode requests on ticks. Breadcrumb line remains own evidence.
- Cold/warm PWA and installed old APK update path; no forced update mid-trip; old Google-sensitive reads rejected appropriately after cutover.
- Public legal links readable anonymously; domain/key/API restrictions verified with both successful and deliberately rejected requests.
- Route review: North Conway ↔ Boston Logan, Portland, local short trip, White Mountains/seasonal-road case, reversed direction, near-water/border pin and nullable destination. Compare Google against known drivable roads, not a rigid OSRM-distance equality.
- PDF/CSV/email/history render correctly under the approved retention policy; no historical amount changes.
- Quota/kill-switch/provider-outage and matched rollback rehearsals, then actual per-SKU counts checked in Google Console. Synthetic data first; production test writes only with explicit release authorization.

## 12. Cross-check and audit notes

### Constraints loaded

Read `AGENTS.md`, the latest handoff/worklog, read-only constitution/boundary rules, system-coherence protocol and ADRs covering money, real road distance, D1 atomicity, single Flutter app, reporting and private database recovery. Governance notes containing legacy React/cookie descriptions were reconciled against current Flutter/Bearer implementation; they were not edited.

No active root/`.tasks` implementation plan existed. The user's already stated Google migration and explicit planning request supplied the scope for creating this plan; no duplicate clarification was required.

### Corrections to the earlier conversational outline

1. Replaced an assumption of a simple seven-map conversion with a complete five-caller billing/data/infrastructure migration.
2. Added a hard Google retention/licensing gate; removed implied permission to keep the existing month-long distance cache.
3. Made atomicity/idempotency and stable referral dropoff recovery prerequisites; `db.batch` alone is not exactly-once execution.
4. Added real autocomplete/map-load cost examples instead of estimating cost from completed trips alone.
5. Corrected key handling: extractable restricted client keys versus truly private server credentials, Workers dynamic egress and CI signing identity.
6. Added release-manifest/device checks, unsupported web marker/overlay behavior and explicit iOS exclusion.
7. Replaced a casual backend-first switch with update compatibility, active-trip drain, matched promotion and data-aware rollback.
8. Required actual resource-isolated staging; existing preview URLs can still bind production resources.
9. Included legal/public pages, terms-version synchronization, hand-written contracts/models, report copies and 31-day retention verification.
10. Kept GPS/dispatch/breadcrumb evidence separate from Google billing services; no route fetch per position update.

### Independent reviewer conclusions

- Backend reviewer: conditional go only after retention permission/design and financial concurrency/retry gates. Identified all five pricing paths, persistent content copies, sequential create/assign writes and referral double-completion/dropoff-recapture risks.
- Client reviewer: conditional go only after cross-platform marker/overlay spike, release permission/signing checks and stale-client strategy. Confirmed seven map surfaces, query/pin/quote races, absent iOS project and unchanged GPS requirements.
- Cross-review: client risks were sent to the backend reviewer; backend retention/financial risks were sent to the client reviewer. Their combined recommendation is isolated validation followed by a coordinated, drain-first cutover, not an automatic provider switch.
- Findings are static review evidence; the plan does not claim Google credentials, live staging, actual driver-device compatibility or policy permission were tested.

### Second-pass reviewer amendments applied

Both agents re-read this saved plan. Each returned a conditional pass, with the following material corrections now incorporated:

- Durable provider-epoch admission/commit checks and draining in-flight requests, not just active-trip rows.
- Completion-capacity reservation at unpriced referral creation, owned by the same idempotent intent across isolates/restarts.
- Explicit optimistic quote acknowledgement rather than an accidental price-lock promise.
- Failure assertions permit only designed usage/intent bookkeeping; financial completion/debt/driver release remain forbidden on provider failure.
- Exact staging CORS origin and capability-header preflight, including correct staging WebSocket target.
- Bounded/lazy Google loading that cannot prevent the rest of the app or public legal pages from starting.

Conditional pass means the plan is ready for user review, **not** that the unresolved G1–G5 release gates have been satisfied. No production-readiness claim is made.

## 13. References (official; checked 2026-10-31)

- [Google global SKU pricing](https://developers.google.com/maps/billing-and-pricing/pricing)
- [Autocomplete sessions and billing](https://developers.google.com/maps/documentation/places/web-service/session-pricing)
- [Google Maps general terms](https://cloud.google.com/maps-platform/terms)
- [Service-specific terms, Routes and Geocoding](https://cloud.google.com/maps-platform/terms/maps-service-terms)
- [Routes policies](https://developers.google.com/maps/documentation/routes/policies)
- [Places policies](https://developers.google.com/maps/documentation/places/web-service/policies)
- [Geocoding policies](https://developers.google.com/maps/documentation/geocoding/policies)
- [API security and proxy guidance](https://developers.google.com/maps/api-security-best-practices)
- [Places authentication](https://developers.google.com/maps/documentation/places/web-service/get-api-key)
- [Routes authentication](https://developers.google.com/maps/documentation/routes/get-api-key)
- [Traffic preference and implications](https://developers.google.com/maps/documentation/routes/config_trade_offs)
- [Quota/usage controls](https://developers.google.com/maps/documentation/routes/usage-and-billing)
- [Budgets versus spending limits](https://developers.google.com/maps/billing-and-pricing/manage-costs)
- [Flutter map package](https://pub.dev/packages/google_maps_flutter)
- [Flutter web map limitations](https://pub.dev/packages/google_maps_flutter_web)
- [Google Maps URLs](https://developers.google.com/maps/documentation/urls/get-started)

## 14. Approval boundary

This review is on hold. Resume provider evaluation under the zero-cost requirement in section 1. A new provider design needs review before implementation or production cutover.

### Audit Notes — 2026-12-03

Rechecked the original seven Flutter screens and five pricing calls against the same local commit. Revised G1 for field recipients, address exceptions, directory use and revocable location consent. Expanded G4 to cover competing completion paths and deferred-price starts. Documented the actual passenger quote and SDK incompatibility, corrected the autocomplete unit, and moved schema readiness ahead of the production booking freeze. Added an installed-APK upgrade rehearsal. These are static findings and acceptance criteria. No rider data, provider credentials, application builds or live bookings were used in this review.
