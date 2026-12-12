# Architecture

The portable core owns job transitions and scheduling. It depends on task source, workspace, execution and delivery contracts. GitHub, OpenCode, Flowgraph and UI code depend on those contracts. One reconciler advances the current obligation from persisted facts. The same reducer works with lightweight fixture adapters.

| Phase | Progress |
|---|---|
| Queued | Authorize and reserve before execution. Wait for prerequisites or capacity. A withdrawn review returns to review. |
| Executing | Observe the exact provider request until a proven outcome. Successful candidates advance to publishing. A safe transient retry returns to queued. |
| Publishing | Scan and publish the pinned SHA, then confirm the linked GitHub PR. Publication retries reuse that candidate. |
| Review | Use GitHub's effective PR state. Current-head changes requested queue rework. A confirmed merge or closure settles the job. |
| Done | Retain admission and action receipts. Explicit retry may reopen an eligible failed or cancelled job after proven inactivity. |

Health is independent of phase. A waiting permission, workflow gate, retry deadline, permanent configuration failure, or uncertain external action records its own condition. When rework exhausts attempts with an open PR, the job is queued and blocked, holds no capacity, preserves the last published candidate, continues observing the PR, and never attempts an autonomous merge. An explicit retry resumes rework if the original review remains effective. A superseding or withdrawn review returns the job to PR review.

## Crash and concurrency behavior

| Durable mechanism | Failure it addresses |
|---|---|
| SQLite job row with unique issue key | Concurrent discovery or a restart cannot create a second job for the same issue. |
| Transactional reservation in the job row | Two canonical projects cannot independently consume the last global slot. The job transition and reservation commit together. |
| Expiring canonical lease with a random owner token | A restarted scheduler can take over while writes from its predecessor are fenced. Lease expiry never releases a reservation. |
| Job revision and dispatched request | A stale action cannot overwrite cancellation or a newer attempt. Recovery observes a possibly dispatched request before any replacement is considered. |
| Location-scoped Flowgraph request claim | Concurrent or restarted workers cannot both deliver one request. The worker rechecks the lease, job, worktree, revision, request ID, expiry, cancellation and trusted policy before dispatch. |
| Pinned SHA and publication or merge intent | A lost remote response is reconciled on the same ref and PR. GitHub must confirm the result before settlement. |

SQLite is embedded in the OpenCode server, with WAL and short write transactions. The private state directory must be local and shared by that server's project and worktree locations. Provider calls occur outside SQLite transactions. Missing executions, unconfirmed cancellation, and live provider waits retain capacity. No state TTL, administrator override, or fabricated provider outcome releases it.

The OpenCode RPC exposes one shared projection for project and aggregate clients. Display lanes, links, capabilities and partial discovery data stay at the UI boundary.
