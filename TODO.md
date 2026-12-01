# TODO

## Updates

- 2026-09-24: GET `/public/document/{id}` and `/fetch` serve an UPDATE image of a scheduled Update before it goes live (public at save); check the Update is live, or accept.

## Sorting

- 2026-09-24: The List rank prefetch reads every List item. Filter it to `doctype` / `label` once the data confirms Document type and milestone never point at other List types.

## Legislation registry: deferred review findings

- 2026-10-01 api/controllers/project.js:643: PUT with no `legislationYear` answers 404 when stored `currentLegislationYear` is missing or not an exact key (`'legislation_2018 '`). Count such rows on test; if any, parse the year suffix.
- 2026-10-01 api/controllers/project.js:754, :812: the moved-under-locked-Act 409 names every locked Act joined with "or". Read the stored key back and name only that Act; update test/controllers/project-locked-act.test.js:161.
- 2026-10-01 api/helpers/demiPush.js:100: `enrichProject` adds proponent and regulation keys to the default-filled 2025 block of 1996, 2002 and 2018 projects (push payload only).
- 2026-10-01 api/helpers/models/project.js:103: every loaded project gains a default `legislation_2025` object, shown in PUT, publish and unpublish responses and the push body, stored on the next `save()`; the `handleProjectTerms` OR at api/helpers/aggregators.js:308 can match it.
- 2026-10-01 api/aggregators/projectAggregator.js:16: `projectLegislation=all` runs extra lookups per row.
- 2026-10-01 api/aggregators/documentAggregator.js:163: the joined-project strip lists (also recentActivityAggregator.js:86, commentPeriodAggregator.js:59) remove only the 2002 and 1996 blocks.
- 2026-10-01 scripts/demi-repush.js:62: `--since` misses projects changed by PUT.
- 2026-10-01 api/materialized_views/reports/documentTaggingProgressByProject.js:156: report views still read the root `$name` (also projectStatsFull.js:19, projectsWithCompletelyTaggedDocs.js:12 and 150, whoPublishedUnpublishedAllUsers.js:112).
- 2026-09-25: add a test for `pushClient.logUnsent()` in `app.js` `shutdown()`. First make `exports.shutdown` (`app.js:247`) reachable: `module.exports = app` (:246) replaces the exports object.
- 2026-10-13 eagle-api: remove the jobs feature: Agenda queue (api/helpers/jobQueue.js, startJobQueue app.js:194), GET /jobs/{jobId} routes, project-doc-export handler, job.js CSV code. Nothing queues a job since #945; the queue polls Mongo every 5 s per pod. Delete wiki Async-Jobs.md too
- 2026-10-30 eagle-api: pr.yaml test job pinned to ubuntu-22.04 for mongo:8.0 kernel check (SERVER-131779); move back to ubuntu-latest when Docker Hub has mongo:8.0.37 or newer.
- 2026-10-09 eagle-api: `api/helpers/demiPushSweep.js` retries flagged rows forever: add attempt counter, backoff, dead-letter after N tries with one error log, stuck-row count; pick N from real test stuck rows.
- 2026-10-09 eagle-api: `shutdown()` in app.js only acts when `express_server` is set, so SIGTERM during the Mongo connect retry is ignored and the process connects later; handle the signal before Mongo is up
- 2026-10-09 eagle-api: delete `/api/public/*` except the Front Door 302 for `/api/public/document/:id/download`; census 30d to 2026-10-19: project/:id 68.6k from 133 IPs, search 60.4k from 1.4k IPs, bots over 84% by UA, real browsers under 5%; no attribution left to do.
- 2026-10-08 eagle-api: prod: 8 Eagle Mongo projects missing from project list, search and `GET /api/project/:id` (e.g. 629f6cf1b9bf2900227acc04; ids in `parity-ids-prod-1.json`); find the filter, then class or fix.
- 2026-10-07 eagle-api: prod: re-push 368 older documents whose `displayName` (341) or `documentFileName` (266) differ from Eagle: ids via `parity-eagle.js`, then `scripts/demi-repush.js --kind document --ids-file --live` from a prod pod.
- 2026-10-20 eagle-api: trim the 21-line history header at scripts/demi-repush.js:5 ("no longer"); comment_scan.py --file flags it.
- 2026-10-14 eagle-api: anonymous cacSignUp (api/controllers/cac.js:11-52) saves any email and sends the CAC welcome mail with no confirmation: add a confirm step or require sign-in.
- 2026-10-14 eagle-api: staff hard delete (api/controllers/document.js protectedDelete ~:811) builds MinIO key `<project>/<project>/<file>`, so files stay in storage; check no two Documents share `internalURL`, then fix. Same bug in api/dao/documentDAO.js:116 (likely dead code).
- 2026-12-01 eagle-api: merge PR 974 (anonymous Item reads hide Organization address fields and non-public Inspection elements/items), then check on test that an anonymous Organization item read has no address fields.
- 2026-12-01 eagle-api: prod gate soak 30d shows only python-requests/curl /api hits (27, last 2026-11-17) plus bot 404s; find who ran them (ask NRPTI/BCMI owners), then PR values-prod.yaml edgeOnlyMode: enforce.
- 2026-10-02 eagle-api: ask DataBC who runs `python-requests` on `/api/v2/projects` from 142.34.x.x.
- 2026-09-25 eagle-api: `api/helpers/pushClient.js`: a 429 delays only its own push; add a shared per-pod pause on 429.
- 2026-09-25 eagle-api: give the repush script its own DEMI APIM subscription, so a repush does not share the 300 calls per 60 s limit with the live pods (security audit in the mirror plan).
- 2026-09-25 eagle-api: `api/helpers/pushClient.js:5` 10 s timeout retries a project push whose DEMI cascade runs longer (cascade twice, false `push-dropped`); give project pushes a longer timeout.
- 2026-10-14 eagle-api: `api/helpers/utils.js:381` comment says a missing `read` counts as public, but the `$redact` stage drops those rows; fix the comment
- 2026-10-20 eagle-api: `PUT /public/project/{projId}/cacRemoveMember` is unauthenticated, hard-deletes on a bare email, still in swagger.yaml; decide auth or removal (open question from the deleted eagle-notify status page).
- 2026-10-20 eagle-api: retire steps R2 and R3 (per-object handler removal, docs/eagle-api-port.md "Retire in eagle-api") after each flip is live on test and prod; keep /reports and /materialized-views/status until DataBC repoints.
- 2026-12-01 eagle-api: Daniel decides the prod deploy of v2.10.121 (public Item reads hide Organization address fields and non-public Inspection rows; checked on test except the Inspection join, test has no Inspection rows); it also carries dependency bumps #969, #971, #972.
- 2026-12-01 eagle-api: check whether the anonymous Project Item read should return `cacEmail`, `cacMembers`, `pinsHistory`, `updatedBy`, `write` and `delete` (seen on dev and test in `/api/public/search?dataset=Item&_schemaName=Project`).
- 2026-11-02 eagle-api: v2.10.119 (A1, E1 `POST /document/stored`, dep CVE bumps) is on test; verify a DEMI minted-id create round-trips on test (needs TE switches, Daniel's go), then prod with Daniel.
- 2026-11-02 eagle-api: resolutions pin decode-uri-component ^0.5.1 (ESM only) breaks query-string parse(); only minio stringify() runs today. Replace with a yarn patch on query-string (copy .yarn/patches in Dockerfile line 27) or drop the pin once minio lifts query-string 7.
- 2026-11-03 eagle-api: group delete (api/controllers/projectGroup.js:71) logs only the project id; pass group id and name into recordAction and pass args so it reaches EagleAudit_CL. Found when a deleted Fording River Extension group could not be named.
- 2026-11-05 eagle-api: readiness gate for admin writes through DEMI: confirm every user a project names (EPD, lead) answers 200 on DEMI `/users/:id`; if not, run `scripts/demi-repush.js --kind user` (dry run first). Test lacks 9 users; Daniel copies them from prod.
- 2026-11-16 eagle-api: tell the NRPTI team their EPIC import must move to DEMI search before eagle-api /api/public retires (pageSize max 500, paging, field names, project shape differ); blocked on an NRPTI contact
- 2026-11-26 eagle-api: `/materialized-views/status` route and its test have no caller since DEMI admin retired; decide keep or remove. eagle-public react FUTURE.md still names DEMI admin
