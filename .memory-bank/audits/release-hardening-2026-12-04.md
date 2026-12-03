# NH Taxi release hardening — 2026-12-04

## Implemented

- Passenger booking, office assignment and referral opening use D1 batches for the trip and its dependent writes. A batch-local event precondition aborts conflicting creation or assignment before it can leave a payment or reserve a driver. General status transitions validate the original status in the same batch as their side effects.
- Only the referral completion endpoint can close driver-opened referrals. Its unique completion event is written in the same batch as the payment, commission, driver update and trip status. Existing sequential repeat requests are still rejected.
- Booking discards stale quotes and refuses parallel submit attempts. Address search requires an explicit submission and discards stale responses. Pin confirmation resolves the selected point on demand. A successful device GPS fix survives an address service failure.
- Breadcrumb capture and uploads are isolated per trip. A late fix from a prior trip cannot enter the next trip's path. Stop waits for the active upload and attempts the remaining batches. This in-memory recorder still needs a durable queue for network outages across app restarts.
- Android's main manifest declares internet access and both approximate and precise foreground location permissions. These are included in release builds.
- Pull requests run credential-free Worker packaging. Hosted Worker previews will require separately provisioned staging resources and credentials before being enabled again.

The OSRM URL, fare formula, referral commission rules and deployed production environment were left in place. No schema migration was required by this batch.

## Remaining release work

| Area | Follow-up |
|---|---|
| Field acceptance | Run a paired driver/passenger Android trip, referral completion, reconnect, screen lock and app switch, plus web report exports. The unit suite does not exercise these native lifecycles. |
| Durable location | Design and test a private per-account queue with retention, logout and restart handling. Capture the genuine dropoff once and recover it across retries. Background driver tracking needs device and permission tests. |
| Authentication abuse limits | Define independent route limits and retry policy, application-wide storage/expiry, and tests for shared IPs, parallel requests and normal login. Review schema or platform bindings before enabling enforcement. |
| Backups | Approve a private encrypted destination, key custody and retention. Verify restoration against isolated D1 before enabling periodic production exports. |
| Notifications and release | Firebase project configuration, notification delivery, a real email inbox check and signed Android distribution need owner-controlled resources. iOS and Trackcar cutover remain separate releases. |
| Address service | Explicit search removes public Nominatim autocomplete. Application-wide quota enforcement and production provider switching still need their own design. |
| Business decisions | Report letterhead needs company details. Report email needs a recipient and trigger. Fixed or job-specific fares and changes to routing await the company's fare decision. |

### Field acceptance sequence

1. Use a synthetic passenger account and an approved test driver in an
   isolated environment. Check login, location permission refusal and granting,
   and pickup selection when reverse geocoding fails.
2. Create and complete a regular booking. Match the accepted fare and payment
   in the office report. Exercise reconnect and document any interruption
   after screen lock or switching applications.
3. Start and complete a driver-opened referral. Verify exactly one payment,
   commission and completed-trip count. Confirm that a delayed or repeated
   status request cannot close it through the ordinary path.
4. Download and inspect PDF and CSV from the web office and open or share
   them on the phone. Record handset, Android version and build ID.

## Validation

- Local implementation commits: `bc20df4` and Android manifest follow-up `3a233f9`.
- Workspace typecheck passed. Backend suite passed 212/212 tests in 38 files.
  The three affected route suites also passed a separate 29-test run.
- Flutter analysis passed. Flutter suite passed 107/107 tests.
- Web release build including Wasm dry-run passed. Worker dry-run passed
  with a 241.28 KiB gzip package.
- Android debug APK built after cleaning the stale generated Gradle asset
  directory. Verified all three permissions in its packaged manifest.
  The separate release manifest merge passed and included the same permissions.
  APK path: `apps/mobile/build/app/outputs/flutter-apk/app-debug.apk`.
  SHA-256: `A93918F15515513B0FC47AED3FF06F8E50B8EE8AE0D4F364B496A7131F709EEA`.
  This build uses the default production API URL. Use an explicit isolated
  API target for field test writes.
- No physical Android handset was available to Flutter on this workstation.
  No CI, production deploy, production smoke or remote D1 writes were run.

## Push and deployment follow-up

- Initial push `3c6fbf8`: Mobile published the web build. The Worker [Deploy
  run](https://github.com/BigDesigner/project-nhtaxi/actions/runs/47217915932)
  stopped at the security gate on [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr).
- Commit `868f981` resolves Hono to 4.13.23 and ws to 8.23.0. The complete
  dependency audit reported zero known advisories, typecheck passed, and all
  212 backend tests passed again before the push. The audit gate remains enabled.
- [Deploy](https://github.com/BigDesigner/project-nhtaxi/actions/runs/47218747234)
  and [Mobile](https://github.com/BigDesigner/project-nhtaxi/actions/runs/47218747229)
  succeeded on `868f981`.
- Live read-only smoke: API health and OpenAPI 200, anonymous driver 401,
  canonical web 200 with the NH Taxi title. No live test trip was created.
- Two historical audit reports remain on disk and are excluded only in the
  local Git checkout.
