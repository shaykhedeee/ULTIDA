# ULTIDA completion roadmap

The everyday journey is **Open project → check measurements → choose room → add furniture → adjust size and finish → review → export**. Project Progress is the single place inside each project to see the next action, review revisions, and edit the seven phases. Rooms & Spaces is the main design workspace. Existing specialist editors remain accessible from the task or object that needs them.

## Starting point

PR #5 at `e5628fbc65b804f2cce4169eef4fb881692054ac` passed the local and GitHub reliability suites. The verified paths include mobile revision recovery, two-editor conflict handling, a confirmed AURA update, and an offline kitchen render and finish edit through gallery reload. On 27 November 2026 Vercel reported an account block for that commit, the public health endpoint returned `402 DEPLOYMENT_DISABLED`, and Supabase migration inspection returned `28P01`. Treat these as the last observed states. The offline render establishes a test baseline. A hosted provider run and workshop acceptance are still open. [PR #5](https://github.com/shaykhedeee/ULTIDA/pull/5) · [Handoff verification](PROJECT_PROGRESS_HANDOFF_VERIFICATION.md)

## 0. Restore the release path

1. Resolve the Vercel account block for the existing `ultida` project and restore read-only access to the existing Supabase migration and security reports. Confirm the actual repository connection and served commit. Reconcile main, the last ready deployment, and PR #5. Inspect remaining PR #4 work individually before bringing it into the native workflow.
2. Verify the production migration ledger, security adviser, durable job health, storage policies, and deployment configuration. Exercise additive migrations in isolation first. Keep the Supabase free plan. Use an isolated writable acceptance environment within available free capacity. Keep any production-connected preview read-only.
3. Establish two authorized editor accounts, a viewer, and an isolated outsider account. Seed two rooms and a measured kitchen fixture. Record the current source SHA, hosted URLs and deployment IDs, schema version, worker version, and rollback deployment. Keep the prior data readable across rollback.

**Gate.** Health identifies the exact candidate and database environment. A sign-in test and private asset access test pass. Hosted write acceptance stays open until an isolated hosted environment is available.

## 1. Finish Project Progress

- Give each project one Progress entry with Design discussion, Site measurement, 3D render, 2D drawing, Laminate selection, Final issue, and Production. Show the current work, owner, due date, blocker, next action, and latest reviewed artifact. Link back to the affected room or editor. Let phases overlap by room and show which rooms have no tracked work.
- Add first-class review rounds that group exact file versions. Preserve original bytes and names, stable family IDs, parent links, room or wall, author, and timestamp. Record change items by geometry, finish, output styling, or documentation. Keep draft, reviewed, issued, approved, and superseded states visible and store decisions against the reviewed version.
- Register generated files from the existing jobs and exports when they commit. Use the source artifact ID to make duplicate callbacks safe. Record the plan or scene revision, room, camera where applicable, and job identity. Keep private downloads short-lived and mint a fresh URL on request.
- Use one version-checked write path for manual edits and AURA actions. Add confirmed commands for remembering a decision, changing a milestone, attaching an existing revision, and reading changes since the last issue. Ask for clarification when multiple records match. Record actor, time, and source in the project activity log. Use project-scoped change notifications with version catch-up on reconnect.
- Dry-run the D1 workspace import with an explicit old-to-native project mapping. Verify file counts and links. Quarantine ambiguous matches for review and record a rollback mapping. Switch writes after the imported data passes comparison. Keep the existing planner and make it account for readiness, remaining minutes, due dates, approval holds, and site travel.

**Gate.** Two editors can update two rooms, add several files to one review round, and see committed updates without refreshing. Concurrent conflicts keep both the saved state and the proposed draft available. Retry, duplicate callback, expired download, project switching, and legacy import fixtures pass. The last approved file stays accessible alongside a new draft.

## 2. Finish the measured-room studio

- Guide designers through PDF, CAD, or image intake, two-point calibration, an independent measurement check, and manual correction of walls, openings, beams, and services. Identify the source of each measurement and give unresolved measurements an owner. Preserve the manual journey when AI is unavailable.
- Consolidate room selection, searchable furniture, Plan/Elevation/3D, and the contextual inspector. Keep the selected object across views. Put geometry tools in Edit room mode. Use docked desktop panels, collapsible tablet drawers, and mobile review and numeric editing with full-screen canvas tools.
- Show scaled catalog placement previews, suggested valid positions, and reasons when an opening, service, clearance, or room boundary blocks a fit. Open size and finish after placement and keep the library category for repeated additions. Support numeric editing and direct resizing for supported modules.
- Keep project internal laminate as an inherited default. Let units and supported components override finishes using searchable swatches and supplier codes. Keep room moodboards linked to actual selected materials.
- Serialize room saves, check the persisted revision, and use a request ID for retries. Commit valid field edits on completion or short idle and drag/resize on release. Keep failed drafts, show the latest saved version on conflict, and persist undo/redo through the same mutation path. Place furniture and prepare required dependent records atomically.
- Give Review one place to resolve incomplete measurements, fit issues, material gaps, failed saves, and stale outputs. Link issues to the affected field. Allow clearly marked draft exports and freeze a reviewed revision when approval conditions pass.

**Gate.** Designers can furnish and revise a measured room without visiting internal layout or scene screens. Desktop, tablet, and mobile journeys cover keyboard navigation, saved-state refresh, pending edits, two tabs, and network loss. At least four of five intended users complete the main journey unaided. Run three representative Guided + Auto inputs and one fully manual input with AI unavailable.

## 3. Finish 3D editing, rendering, and design exports

- Treat the saved measured design, scene revision, and camera as render inputs. Allow dimensions, placement, and cabinet construction changes through the 3D model and its inspector. Store a new design revision for geometry changes. For component laminate edits, reuse the camera and geometry and validate that changes stay inside the selected region.
- Trace each render from plan and scene through the deterministic base, provider, QA, storage, asset registration, and gallery reload. Log commit, job ID, scene, room, camera, first failure, and retryability. Test missing geometry, camera, material mask, provider downtime, QA rejection, storage failure, duplicate jobs, and stale responses offline first.
- Exercise a study with a beam, a kitchen with an opening, and a wardrobe finish revision. Obtain approval for the render budget before a paid canary. Run the canary against the exact hosted release candidate and verify the stored result reopens after sign-in. Exercise approval and rejection separately from generation.
- Generate dimensioned plans, elevations, and supported design exports from the same reviewed revision. Check dimensions, source IDs, filenames, MIME types, and successful reopen. Show older output as outdated when relevant inputs change. Use the exact approved files in a dated final issue manifest.

**Studio launch gate.** Pass the canonical release checklist on the exact candidate, including authenticated preview walkthroughs, private storage access, provider evidence, and export checks. Promote the tested Vercel artifact and repeat the smoke test on production. Monitor save conflicts, job failures, and export failures, and retain the prior deployment for rollback. [Release checklist](RELEASE_CANDIDATE_CHECKLIST.md)

## 4. Prove the kitchen design-to-production workflow

- Use a real measured kitchen, with verified openings and service locations. Produce three feasible modular layouts when the room permits and explain constraints when fewer fit. Verify cabinet construction, drawers, shutters, fillers, service clearance, installation tolerances, and hardware compatibility.
- Map verified Merino laminates and Ebco/Hettich hardware to supplier codes, specifications, compatible construction, and source evidence. Keep unknown specifications, quantities, and prices explicit. Record permission scope before hosting third-party catalog assets.
- Produce dimensioned elevations, DXF, BOM, cutlists, face-A/face-B and edge schedules, hardware counts, and physical panel IDs. Test nesting against sheet stock, grain direction, kerf, rotation, and material grouping. Scan panel labels and reconcile every label to a specific part and revision.
- Generate a quotation from the same reviewed fingerprint with scope, quantities, rates, taxes, totals, and exclusions. Geometry and material changes invalidate the affected release and quote. Record production approval against the exact package.
- Have the receiving workshop inspect the drawings, import the proposed machine-specific files, and validate a representative fabrication sample. Record machine, format, stock, tool settings, measured tolerances, and any corrections. Mark only accepted formats and construction combinations as production-ready.

**Kitchen production gate.** A designer and workshop reviewer sign off one real kitchen. The scene, renders, elevations, panel schedules, cutlists, nesting, labels, hardware, and quote reconcile to the same reviewed revision. Every production file reopens or imports in its intended tool and the workshop confirms the sample fits its tolerances.

## 5. Extend proven coverage

Apply the same room, construction, material, and output checks to wardrobes and studies first, then TV, crockery, pooja, beds, and utility units. Add a measured fixture and construction evidence for each family before extending production-ready status. Keep client communications outside this release. CRM, procurement, installation scheduling, and billing are outside this roadmap.

## Execution and evidence

Start release recovery and offline studio work in parallel. Ship the studio after its hosted gate. Use the kitchen as the production acceptance fixture before expanding the catalog’s verified coverage. Record a baseline and pilot result for revision rounds per room, time to first review, reopened issues, duplicate render jobs, and time per status update. Record the exact SHA, environment, fixture, test IDs, and output fingerprints for every signed-off gate.
