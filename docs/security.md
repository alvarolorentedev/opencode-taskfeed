# Security boundaries

GitHub owns issue, repository-policy, review, and merge facts. A ready label authorizes intake only if its active timeline event has an authorized actor. A changes-requested review is authorized against its current associated PR and commit at the execution boundary. GitHub, repository tooling, CI, and external reviewers decide whether a change is acceptable and when it can merge.

OpenCode owns agent configuration and execution permissions. Worktrees provide Git checkout isolation and preserve the canonical checkout; they are not operating-system sandboxes. Code running through OpenCode has the permissions of that OpenCode process. Where repository-controlled configuration must not change permissions or add executable plugins, configure OpenCode managed policies. Taskfeed does not parse, hash, or enforce provider configuration. Make GitHub publication credentials available to the Taskfeed server and control agent access through OpenCode.

Taskfeed uses argument arrays for external calls. Before publishing, it verifies the assigned worktree, branch, candidate commit, and destination repository. It pushes the exact recorded commit using standard Git with submodule recursion disabled. Git hooks, GitHub push protection, repository policies, security scanning, CI, and external review make and enforce their own decisions. Taskfeed does not inspect implementation content, force-push, bypass hooks, or deploy.

Taskfeed holds capacity for execution that may be active. A lease is a writer fence. Permission waits, missing provider records and interrupt acknowledgements do not prove inactivity. The private local database contains prompts and operational metadata and should remain accessible only to the OpenCode service account.
