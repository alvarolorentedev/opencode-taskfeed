> **Superseded:** On 2026-12-14 the maintainer approved the full production XState v5 migration in issue #51. The handwritten lifecycle has been replaced by the single authoritative machine described in `docs/architecture.md`; this feasibility record is retained only as the Gate 0 inventory and slice evidence. See `docs/plans/issue-51/IMPLEMENTATION.md` for the delivered change and measurements.

# Issue #51 feasibility: XState durable job lifecycle

Status: **gate failed, maintainer decision required** (do not land a same-size or larger machine).

Base: `main` at `0d11f32f0b9e4a2f0179be44fa812aff693a142b` (Taskfeed 2.2.0), 2026-12-13.
Evaluated dependency: `xstate@5.33.5` (stable v5, exact dev dependency), pinned because
`initialTransition`/`transition` pure transitions landed in 5.19.

This report is Gate 0 (inventory) and Gate 1 (feasibility slice) from the issue. Gate 2
(full implementation) is intentionally not started: the slice proves the mechanics, but
not the mandatory substantial net reduction in production code.

## Decision needed

The issue requires a **substantial net reduction** in production implementation and says to
stop rather than land a same-size implementation. The measured evidence points below the
30–50% ambition. Pick one:

1. **Close #51 as not cost-effective.** Keep the handwritten reconciler. This report is the
   evidence trail.
2. **Approve a small targeted cleanup without XState.** Remove the redundant `reserved`,
   `outcome`, and `request.dispatched` mirrors and derive them from lifecycle state; expected
   saving is ~60–100 production lines (3–5% of the affected set), not 30–50%.
3. **Relax the reduction requirement** and authorize an XState rewrite that is roughly the
   same size as today. The slice shows the mechanics work, but the project would carry a new
   dependency and a second vocabulary for no measured line reduction.

Do not interpret this report as approval for option 3.

## Baseline production size (Gate 0)

Counted with `wc -l` on production TypeScript only; tests, docs and lockfiles are separate.

| File | Lines | Lifecycle responsibility |
|---|---:|---|
| `src/core/job.ts` | 130 | persisted Zod schema, cross-field refinements, phase transitions, generic `change()` |
| `src/core/scheduler.ts` | 672 | reconciliation, admission, capacity, dispatch, observation, publication, retry, commands |
| `src/core/review.ts` | 347 | review window/notice, feedback, delivery, merge outcomes, conflicts |
| `src/storage/database.ts` | 301 | JSON bodies, migrations 6/7, revision CAS, leases, capacity, workers |
| `src/runtime/service.ts` | 285 | lifecycle commands, snapshot, archive/adopt/cleanup |
| `src/runtime/server-commands.ts` | 163 | command surface and status text |
| `src/runtime/projection.ts` | 42 | status/action projection |
| **Affected set** | **1,940** | |
| all production `src/**/*.ts(x)` | 10,894 | |

The issue's "under consideration" number (about 2,000) matches this set. The rest of `src`
(adapters, GUI/TUI, config, GitHub, workspaces) is not lifecycle storage and should not be
rewritten for #51.

## Gate 0 inventory

### Five public phases, many implicit substates

| Public phase | Implicit substates observed in code | Fields that act as state |
|---|---|---|
| queued | fresh, dependency waiting, command rejected, paused, eligible retry, cancellation requested | `health`, `retry`, `retryEligibleAt`, `cancellation`, `commandReceipts` |
| executing | admitting (`request.dispatched=false`), running, cancelling, waiting/unknown provider, deadline, conflict execution | `request.dispatched`, `cancellation`, `handle.operation`, `health.kind` |
| publishing | candidate not recorded, candidate recorded, candidate changed, dirty/uncommitted, publication disabled, no change, unchanged rework, conflict validation | `candidate`, `summary`, `health.code`, `conflict.failed` |
| review | review window/notice pending, rework available, manual completion ready, automatic delivery ready, merge uncertain, merge accepted observing, conflict pending/failed, external head adopted, mode changed, stale/rejected | `reviewWindow`, `reviewNotice.status`, `pendingDelivery.status/origin`, `conflict`, `health.code` |
| done | merged, local, no-change, failed, cancelled, closed, external change; eligible or not for retry/re-enqueue | `outcome`, `artifact`, `health`, `archived` |

Mermaid view of the current implicit machine (external observations omitted):

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> executing: workspace + request reserved
  queued --> review: external completion/retry
  queued --> done: cancelled/failed/closed
  executing --> queued: retryable failure / admission rejected
  executing --> publishing: success + publication enabled
  executing --> done: local success / cancelled / failed
  publishing --> review: published
  publishing --> done: no change / local / closed
  publishing --> queued: retryable publication failure
  review --> queued: rework, conflict execution, retry
  review --> done: merged, closed, external change
  done --> queued: eligible retry/re-enqueue
```

### Redundant lifecycle fields

These are written independently today and can disagree with `phase`; the Zod
`superRefine` exists to catch some of the disagreement:

- `phase` vs `reserved` (`reserved` is exactly `phase === "executing"`).
- `phase === "done"` vs `outcome` (exactly one of seven values).
- `phase === "review"` vs `artifact` / `pendingDelivery`.
- `request.dispatched` vs executing admission.
- `pendingDelivery.status` vs whether a merge request crossed the provider boundary.
- `reviewNotice.status` vs notice delivery.
- `conflict.failed` vs review health code.
- `cancellation` vs the executing/cancelled phases.
- `health.kind` vs queued blocked/waiting/retry states.

### Mutation sites

`src/core` has 72 separate `save()` sites (49 scheduler, 23 review) and almost every one
passes a different partial patch. `change()` is called 35 times across production and tests.
Each site independently knows which fields to clear:

- leaving review clears `pendingDelivery`;
- entering review clears `reviewWindow` and `reviewNotice`;
- a changed artifact SHA clears `reviewContext`;
- entering done clears `conflict`;
- `reserved` is recomputed on every write.

No single place owns those invariants, which is the real duplication. XState can own it,
but the external-operation driver still has to call provider/workspace/delivery and build
the human messages at every one of these sites.

## Gate 1: XState v5 slice

Committed at `tests/feasibility/xstate-lifecycle.test.ts`.

- Uses `createMachine`, `initialTransition`, `transition`, `machine.resolveState`.
- Persists one versioned document `{ version: 1, value, context }`; rejects other versions.
- Runs actions only by returning them from `transition`; `assign` is the only mutation.
- Derives capacity from `json_extract(body, '$.value.executing')`, never a mirror flag.
- Keeps a lease plus revision CAS in SQLite and proves a second scheduler cannot write.
- Covers: determinism, persist/restore, capacity retained while `executing.cancelling`,
  two-scheduler lease + stale revision, lost merge response observed before retry,
  crash before durable intent (one retry), retry due time across restart, stale head.

Observed result: `8 passed` in 87 ms, and `bun run typecheck` passed. The full existing suite
is unchanged at `254 passed | 12 skipped`.

Slice size (production-equivalent code only, excluding tests): **145 lines** — 86 machine
lines and 59 serialization/fence lines. It replaces a deliberately narrow fragment. It is
not a full machine.

## Why the gate fails

1. **The slice is smaller than the current fragment, but it omits most of the product.**
   It has no intake authorization, command receipts, generation fences, review windows or
   notices, conflicts, rework, delivery modes, retry policy, current messages, or provider
   adapter boundaries. Those are the majority of `scheduler.ts` and `review.ts`.
2. **A full rule machine is not smaller than the rules it replaces.** A scratch prototype
   covering the whole transition vocabulary (all seven outcomes, admission/cancel, publish,
   review delivery, conflict, retry) was 376 lines before the effect driver, messages,
   receipts and Zod validation. The current rule-bearing code in `job.ts`, `scheduler.ts`
   and `review.ts` is 1,149 lines total, but it also contains the effect driver.
3. **The irreducible driver remains.** Even with every state decision removed, the
   scheduler must still call `source.observe`, `source.authorize*`, `workspace.*`,
   `provider.*`, `delivery.*`, map errors, and construct the user-facing messages. The
   current files contain 45 `await` call sites and 37 long message strings; those move, they
   do not disappear.
4. **Projected best case is below the acceptance threshold.** A machine plus a slimmed
   driver plus context/schema is plausibly 900–1,000 lines against 1,149 today (about
   13–22% of the core), or roughly 1,700–1,800 against the 1,940 affected set (about
   7–13%). That projection is optimistic and assumes no fidelity loss; it is far from
   30–50%, and the issue forbids hitting a number by dropping checks or moving complexity
   into configuration.
5. **Persistence is not the bottleneck.** The SQLite representation is already one JSON
   document, one revision CAS and one lease. `getPersistedSnapshot`/`restore` would replace
   `JobRecord.parse` and `JSON.stringify` with a versioned wrapper, not remove a subsystem.
   The v6/v7 migrations are small and already transactional. The capacity index would move
   from `$.reserved` to `$.value.executing`; that is a wash.

## What is genuinely worth deleting (smaller alternative)

If the maintainer wants a cleanup without the XState risk:

- derive `reserved` from the executing state instead of storing and validating it;
- encode `outcome` as done substates or derive it from one terminal fact;
- derive admitting/running from `request` and `handle` instead of `request.dispatched`;
- clear review-only fields in one `leaveReview` helper;
- keep Zod at the persisted boundary and keep the receipts/generation checks.

Estimated saving: 60–100 production lines. It does not justify a new dependency, a new
machine configuration, or a second persisted representation. It also does not satisfy the
issue's 30–50% ambition.

## Validation performed

- `bun run test`: 29 files passed, 2 skipped; 254 tests passed, 12 skipped (baseline).
- `bunx vitest run tests/feasibility/xstate-lifecycle.test.ts`: 8 passed.
- `bun run typecheck`: passed.
- No live GitHub, OpenCode provider, Flowgraph, push, merge or release mutation was run.

## Risks / limits

- `node:sqlite` prints the experimental warning in Node 25.4.0; the existing suite already
  does this.
- The 30–50% estimate for the full migration is a projection from the inventory and the
  prototype, not a delivered refactor. A full implementation could be larger than today.
- If XState is kept, the package adds about 19 KB minified (about 6 KB gzip) to the runtime
  bundle and a new production dependency; the slice keeps it as a dev dependency because it
  is not wired into production.
