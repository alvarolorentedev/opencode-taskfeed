# Security

Taskfeed treats the local developer environment, repository configuration, OpenCode agents and provider credentials as trusted. It treats GitHub issues, comments, linked PR text, attachments and repository content as untrusted input.

## Trust boundaries

| Trusted | Untrusted |
|---|---|
| `.taskfeed/config.yaml` in the canonical checkout | Issue titles, bodies, comments, attachments |
| OpenCode agent definitions, models, permissions | PR descriptions and external review text |
| The installed plugin and Flowgraph workflow source | Files created/changed by an automated agent |
| Explicitly configured enqueue/approval GitHub accounts | A ready label by itself |

Configuration, agents and Flowgraph workflows are resolved from the canonical checkout. A worktree cannot silently alter scheduler permissions or trusted configuration for subsequent steps. Flowgraph workflow hashes at the worktree must match the canonical validated workflow.

## Authorization

### Enqueue

A ready label is only a scheduling signal. Taskfeed reads the GitHub issue timeline and requires the label to have been applied by an account in `enqueue_users`. Unauthorized signals are ignored and surfaced as warnings.

### Approval

Only `authorized_users` can decide gates. Commands must match the current gate ID, revision, repository, issue, job and captured reviewed SHA. Stale, duplicate, malformed, pre-gate and edited/replayed decisions are rejected. Natural language is never an approval.

GitHub attributes comments to an account. If ChatGPT and the human share the same authenticated account, GitHub cannot distinguish them. The configuration delegates authority to that account explicitly.

## External side effects

- Publication is opt-in.
- Only Taskfeed-owned branches are pushed.
- Pushes never use force; non-fast-forward failures block publication.
- A draft PR is created or reused; PR head SHA is verified.
- Secret/protected-file/oversized-file scanning occurs before push.
- Approvals never merge or deploy.
- Taskfeed does not auto-approve native permissions.

## Native permissions

OpenCode's permission rules remain authoritative. Taskfeed adds session-scoped deny rules for external directories and `.taskfeed/**`, but never replies to a permission prompt. A pending permission is a blocker and retains capacity until the user decides it.

**Worktrees are not a sandbox.** Shell tools have the host user's filesystem, process and network authority. Prompt instructions are not a security boundary. Prefer explicit OpenCode shell deny/ask policies for unattended execution.

## Prompt injection

Issue content is delimited and labeled untrusted, but prompt boundaries are not a security mechanism. The real controls are:

- no issue-controlled configuration;
- no automatic permission approval;
- canonical-only policy provenance;
- explicit enqueue/approval allowlists;
- isolated worktrees and session restrictions;
- no automatic merge/deploy.

## Credentials

- GitHub operations reuse the `gh` CLI authentication.
- Git operations reuse the user's existing Git credentials.
- Taskfeed does not read provider API keys or instantiate a separate model client.
- Logs redact common token formats.
- GitHub comments never include local environment variables or provider credentials.

## Filesystem

- Config must be a regular file under the canonical `.taskfeed` directory; symlinks are rejected.
- Worktree paths are checked against OpenCode's worktree inventory.
- Cleanup refuses the canonical checkout, dirty worktrees, and branches not owned by Taskfeed.
- Publication validates the exact remote head SHA.
- External content never becomes a shell command string: `gh`/`git` calls use argument arrays.

## Recovery

An unprovable admission or outcome is blocked, not replayed. Capacity is retained for ambiguous executions. This prioritizes avoiding duplicate side effects and secret/data loss over automatic progress.

## Reporting

Do not include provider tokens, GitHub tokens, private issue bodies or local absolute paths in security reports. Redact logs before sharing.
