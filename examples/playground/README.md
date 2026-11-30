# Playground

A complete native workflow example for a disposable GitHub repository.

1. Copy `config.yaml` to `.taskfeed/config.yaml` in the disposable repository.
2. Replace `your-github-login` with the GitHub account that will authorize and
   approve work.
3. Copy `opencode.jsonc` to the repository root, or install the same package
   version globally.
4. Create or use an existing native OpenCode `build` agent.
5. Authenticate `gh` for the disposable repository and start OpenCode in the
   canonical checkout.

The committed example keeps automation and publication disabled. Enable them
only after the repository, identities and agent are correct:

```yaml
scheduler:
  enabled: true

publication:
  enabled: true
```

Global execution capacity defaults to one and `scheduler.concurrency` is also
one, so this example runs one job at a time.

## Minimal first test

```sh
gh issue create \
  --repo your-account/your-disposable-repo \
  --title "Clarify the README" \
  --body "Add one sentence explaining how to run the project."

gh issue edit <number> \
  --repo your-account/your-disposable-repo \
  --add-label agent-ready
```

Use an enqueue user from `approvals.enqueue_users` to apply the label. Taskfeed
verifies the actor and label event before creating a job, consumes the label,
creates an isolated worktree, runs the `build` agent, and expects the agent to
commit and leave the worktree clean.

With publication enabled, Taskfeed pushes only its Taskfeed branch and opens a
draft pull request, then posts a review gate on the issue. Review the draft PR,
then request rework or approve:

```text
/taskfeed request-changes <gate-id> <revision>

Add the missing example.
```

```text
/taskfeed approve <gate-id> <revision>
```

Only configured `authorized_users` are accepted. Approval is bound to the exact
reviewed commit. Taskfeed never merges the PR.
