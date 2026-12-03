# Dependabot review — 2026-12-04

Reviewed the seven open pull requests against the current deployment and toolchain. Reviewed diffs and GitHub Actions results before merging.

| PR | Decision | Evidence |
| --- | --- | --- |
| [#10](https://github.com/BigDesigner/project-nhtaxi/pull/10) | Merged as `2012db2` | Cloudflare Vitest plugin 1.10.1, Workers types 5.20261129.1, Vitest 5.1.2 and Wrangler 4.169.1. Frozen install, audit gate, typecheck, Workers tests, Worker packaging and Mobile tests passed on the reviewed head. |
| [#8](https://github.com/BigDesigner/project-nhtaxi/pull/8) | Merged as `3e4e6a4` | pnpm setup 6.1.1 and Java setup 6.3.0. Version references are the only workflow edits. PR build and tests passed. The manual APK workflow did not run. |
| [#7](https://github.com/BigDesigner/project-nhtaxi/pull/7) | Left open | Node 26 types target a newer runtime than the Node 24 GitHub Actions version. |
| [#5](https://github.com/BigDesigner/project-nhtaxi/pull/5) | Left open | Flutter frozen dependency installation failed. The router 18 major update needs a current lock and navigation/role/deep-link validation. |
| [#4](https://github.com/BigDesigner/project-nhtaxi/pull/4) | Left open | Flutter frozen dependency installation failed. Secure storage 11 removes legacy support. Existing installations need an upgrade check that confirms saved sessions remain readable. |
| [#3](https://github.com/BigDesigner/project-nhtaxi/pull/3) | Left open | Flutter frozen dependency installation failed. Cupertino icons 2 moves to the new Cupertino UI package and needs SDK and UI compatibility checks. |
| [#2](https://github.com/BigDesigner/project-nhtaxi/pull/2) | Left open | The PR is conflicted with current main. The TypeScript 7 compiler migration has old green checks and needs fresh validation on the combined tree. |

Routing configuration and application code are unchanged by the two merges.

On combined code `3e4e6a4`, the local frozen install and full dependency audit
passed with zero known advisories. Typecheck, all 212 backend tests and
Wrangler's dry-run passed. [Deploy](https://github.com/BigDesigner/project-nhtaxi/actions/runs/47227305289)
and [Mobile](https://github.com/BigDesigner/project-nhtaxi/actions/runs/47227305240)
both succeeded. The public API health and OpenAPI endpoints and the canonical
web home page returned HTTP 200. CI validated the web release. The updated Java
setup has not been exercised by the manual APK workflow.
