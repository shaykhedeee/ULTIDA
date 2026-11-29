# ULTIDA branch consolidation and Vercel recovery

## One development branch

Use `main` as the permanent development branch after the consolidated candidate in PR #5 passes the [release checklist](RELEASE_CANDIDATE_CHECKLIST.md). PR #5 contains the native Project Progress workflow, review rounds, and the selected November studio fixes. The older branches retain the source history.

| Remote branch | Finding and disposition |
| --- | --- |
| `main` | Native studio, pipeline, and production baseline at `7cba9e1`. |
| `codex/project-progress-handoff` | Integration candidate in PR #5. Preserves project progress, review rounds, approved history, and native AURA updates. |
| `feature/crm-phase-file-sync` | PR #4 forwards work to a separate CRM and failed Reliability. Native Progress and AURA cover the release scope. |
| `codex/ultida-studio-completion-20261106` | Integrated the verified-measurement check, the finish save feedback fix, and the room revision check. The broader studio patch overlaps current placement and inspector code. Its atomic save migration requires an isolated two-editor policy test because the historical release reported creator-sensitive row policies. |
| `codex/ultida-launch-audit-20261005` | Historical client presentation, drawings, and moodboards. Client communication is outside the studio release. |
| `codex/ultida-launch-20261004`, `codex/ultida-unification` | Same tip. Historical laminate and catalog placement work. Retain the current library and placement implementation. |
| `bain`, `codex/main` | Same tip. Historical CAD navigation and presets. Retain the current room editor given the overlapping implementation. |
| `codex/release-recovery-20260728` | Elevation assets and their regression test match the current tree. |
| `arena/01a08e58-ultida` | Sandbox Vite host change. The current config already lists allowed sandbox hosts. |

## Restore the existing Vercel project

1. Sign into the Vercel account that owns `shays-projects-4d072282`. Open the team Usage view and identify which resource crossed its limit and over what period. Check the owner inbox for Vercel's fair-use notice and any reinstatement instructions.
2. Follow the reinstatement instructions. Review plan limits, recent consumption, and the team's billing and spend settings. Fix the workload responsible for the overage. If the notice or dashboard gives no reinstatement action, contact Vercel Support from the affected team. Include project `ultida`, team slug, and API request ID `iad1:bom1:iad1:sfo1::fmhhs-1795943219506-5e20640fa23d`. A direct preview request returned `402 resource_creation_blocked` and said the team exceeded fair-use limits. Confirm any plan or billing change with the team owner. [Vercel recovery guide](https://vercel.com/kb/guide/why-is-my-account-deployment-blocked) · [Vercel Support](https://vercel.com/help#issues)
3. Confirm the Vercel project still links to `shaykhedeee/ULTIDA` and uses `main` for production. Check Node 24 and the existing root monorepo build settings. Compare the production environment configuration privately with `.env.example`. Confirm the server API, worker, and database point to the intended environment. Restore read access to the Supabase migration ledger, which previously reported `28P01`.
4. Create a Preview from the exact PR #5 candidate and confirm its SHA at `/api/health`. Keep production-connected previews read-only. Run write and collaborator acceptance in an isolated environment.
5. Finish the release checklist, preserve the previous ready deployment as rollback, and merge PR #5 into `main`. Verify the serving SHA and deployment before running live sign-in, save, render-gallery and export smoke tests. Monitor usage after release and investigate any unexpected growth by resource and route.
