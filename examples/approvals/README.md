# External review decisions

Taskfeed posts a gate to the issue. Only users in `.taskfeed/config.yaml` `approvals.authorized_users` can decide.

Approve:

```text
/taskfeed approve <gate-id> <revision>
```

Request changes:

```text
/taskfeed request-changes <gate-id> <revision>

Add a regression test and handle the empty-response case.
```

Flowgraph declared outcomes:

```text
/taskfeed outcome <gate-id> <revision> <declared-outcome>
```

The command must be the first line of a comment created after the gate. It is bound to the exact issue, gate, revision and reviewed remote commit SHA. Stale/edited/replayed decisions are rejected.

If publication is disabled or failed, Taskfeed blocks external review instead of presenting local-only code as ready.
