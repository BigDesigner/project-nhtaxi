# Handoff

- **Updated**: 2026-12-04; interactive; branch `main`.
- **Latest validated code**: `fa6afa3`; Worker CPU improvements.
- **Maintenance base**: `00bf1e1`; freshly fetched `origin/main` matched 0/0.
- **Implementation**: `d65b1a9`; pnpm fix `56baf1c`; latest CI follow-up `e0ea4b3`.
- **Repository**: public, `https://github.com/BigDesigner/project-nhtaxi`.
- **Workspace**: `C:\Users\bigde\.antigravity\project-nhtaxi`; one worktree.
- **Local pre-existing files**: two untracked old audit reports,
  `audit-4e246d5.md` and `audit-a5b1791.md`, preserved unchanged.

## Latest changes

Both Worker CPU improvements are in `main`. The Worker bundle matches the
verified candidate deployed as `a5fc5961-6334-456e-bd50-7e615fa356c0`.
The 15-minute cron and build-time OpenAPI are live. Workspace typecheck,
215 API tests, Worker dry-run, and the live OpenAPI response digest passed.
See the [Worker report](../.memory-bank/audits/testreport-26a45c8.md).

Dependabot PRs #10 and #8 were merged after their PR checks passed. The
remaining major upgrades and the Node types mismatch are recorded in the
[Dependabot review](../.memory-bank/audits/dependabot-review-2026-12-04.md).
The combined deployment and live HTTP checks passed.

Dependency/security maintenance is implemented. See
`.memory-bank/audits/maintenance-2026-10-27.md` for versions, rationale,
validation and deliberate version holds; raw npm/Flutter reports are beside it.

- API runtime dependencies and test/deploy tools updated; full npm audit zero.
- Cloudflare Vitest plugin replaces the retired pool package; Vitest 5.
- Flutter compatible dependencies refreshed; licensed PDF fonts bundled locally.
- HTTP size limits/security headers; framework errors preserve HTTP status.
- Updated Actions, locked deployment tools, lockfile enforcement and Dependabot.
- Plaintext D1 backup artifact uploads removed. One old artifact deleted with
  explicit user approval; zero artifacts remained immediately afterward.
- **Recovery**: pre-deploy export stays only on the ephemeral runner; durable
  recovery is D1 Time Travel, **7 days on Free**. Longer retention requires a
  private encrypted destination (ADR 0011). No production reset was performed.

## Validation

- December 4 local validation: 212/212 backend and 107/107 Flutter tests.
  TypeScript, Flutter analysis, Worker dry-run and web release build passed.
  Android debug APK built with internet and foreground location permissions.
- December 4 [API deploy](https://github.com/BigDesigner/project-nhtaxi/actions/runs/47218747234)
  succeeded after dependency updates. Live health and OpenAPI returned 200.
  Anonymous driver profile returned 401. Security headers were present.
- December 4 [Mobile](https://github.com/BigDesigner/project-nhtaxi/actions/runs/47218747229)
  passed Flutter validation and deployed the web build. The canonical web
  hostname returned 200 after deployment.
- The numbers below record the October 27 deployed baseline.

- Workspace TypeScript: clean.
- Backend: 209/209 tests, 38 files.
- Flutter analysis: clean; tests 105/105.
- Full and production npm audits: zero known advisories.
- Worker dry-run and release web build: passed.
- Drizzle generation: passed, no schema changes or new migrations.
- Android debug APK (ARM32/ARM64/x86_64): passed.
- First Deploy failed on the old broken pnpm 11.12.0 pin; fixed to verified 11.28.9.
- CI on `e0ea4b3`: Deploy + Mobile succeeded, API + web deployed.
- Live API smoke: 200 health/OpenAPI, 401 anonymous driver, 415 unsupported media, 413 oversized request, 204 allowed CORS; security headers verified.
- Evidence: `.memory-bank/audits/ci-results-2026-10-27.json` and `live-smoke-2026-10-27.json`.
- Canonical web URL returned 200. The alternate Pages hostname hit a transport
  reset from this environment; it is not counted as verified.
- A documentation-only follow-up records results without rerunning unchanged
  application checks; `active-session.json.last_commit` names validated code.

## Next action

**2026-12-04 — Release hardening.** See
[the release hardening report](../.memory-bank/audits/release-hardening-2026-12-04.md)
for the D1 trip guards, booking and GPS fixes, PR packaging, test evidence,
and remaining work. The Google migration is still on hold. Complete
real-driver Android acceptance before promoting driver tracking behavior.

**2026-12-04 — Keep the public OSRM demo for now.** The owner spoke with the
company, which may use fixed fares or fares that vary by job. Keep the current
routing configuration and pricing behavior in place while the company decides.
Self-hosted OSRM and provider changes are deferred. Revisit route-distance
requirements once the fare rules are confirmed.

**2026-12-03 — Zero cost is mandatory for maps, address search and routing.**
The Google Maps Platform migration plan is on hold. External map links remain
eligible for navigation. Evaluate production-suitable free services with no
automatic overage charges. Preserve real road distance and fail closed when
pricing is unavailable.

**2026-10-31 — Google Maps migration plan saved; implementation deferred at
the user's request.** Read `.tasks/implementation_plan.md` before resuming.
The plan includes two independent subagent reviews and their cross-check
amendments. Planning is complete; implementation and production cutover have
not been approved or started. Begin with Phase 0 only after the user resumes
and approves it. Do not treat the plan as proof that Google retention terms,
credentials, quotas, staging isolation or real-device checks have passed.
No Google services, billing settings, secrets or production data were changed.

Resume feature development or device testing after reading the maintenance
report. Present a plan before sizeable changes. Follow-up hardening includes
private longer-term backups and durable HTTP auth-abuse throttling; this
maintenance did not implement authentication rate limiting. TypeScript 7 and
Flutter router 18 / secure-storage 11 / UI migrations are explicitly held for
separate compatibility/device validation, not silently forgotten.

## Production context retained from the previous handoff

Production was reset for launch earlier: only `info@nhtaxi.com` admin survived;
cities/pricing were retained. This is historical context, not a claim that the
production database still has one user today. No new row counts were queried.
R2 may still contain orphaned files from that historical reset; no purge was run.

`info@nhtaxi.com` is already an admin. Optional dual-role conversion to
`role: driver, isAdmin: true` is a deliberate user decision, not a missing setup
step. Resource names keep `gnncab` for compatibility (ADR 0009). Domain cutover
from Trackcar is governed by ADR 0010; do not repoint `app.` or `tracker.` early.

## User-owned setup and device checks

- Rotate the admin password through the app as a precaution: the removed public
  backup could have contained account hashes. Its contents/access were not
  inspected, so no claim of confirmed credential compromise is made.
- Firebase project, `flutterfire configure`, FCM service account secret and real
  push delivery remain pending. Never ask for or print secrets.
- User previously said Brevo was configured; actual welcome/trip email delivery
  still needs a real inbox check. Successful requests alone do not prove mail.
- Review routing once the company confirms the fare model. Until then the
  configured demo is temporary and pricing still fails closed on route failure.
- Supply report address/tax number when wanted. Real branding assets are wired.
- Device checks: referral happy path with approved driver; live driver GPS to a
  passenger; admin/dual-role behavior; PDF/CSV download/share; branded headers,
  native icon/splash and native APK installation. Automated builds do not prove
  these physical-device interactions. PWA operation was previously confirmed.
- App-store signing and iOS project setup remain out of scope for this pass.

## Environment notes

- Local Wrangler historically authenticated to another Cloudflare account;
  use the repository's authenticated deployment workflow for production. Never
  assume local CLI auth reaches this D1. No secrets were read or changed here.
- Windows Flutter tests initially hit a read-only generated asset directory;
  removing only workspace-local `build/unit_test_assets` fixed it.
- Git hooks remain enabled; commit anonymity and secret review still apply.
