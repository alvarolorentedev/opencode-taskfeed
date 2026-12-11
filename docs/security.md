# Security boundaries

GitHub owns issue and review facts. A ready label authorizes intake only if its active timeline event has an authorized actor. Review authorization is independent and bound to the exact scanned PR head. GitHub must enforce required checks and branch rules for any Taskfeed-initiated merge.

Worktrees isolate Git checkout changes and preserve the canonical checkout. They are not operating system sandboxes. OpenCode owns the agent's permissions and Taskfeed never grants approval. Make GitHub publication credentials available to the Taskfeed server and control agent access through OpenCode policy. A workflow or worktree policy update cannot expand a job's permissions.

Taskfeed uses argument arrays for external calls. Publication verifies canonical repository identity, worktree and ref ownership, linked PR identity and fast-forward history. It scans outgoing commits, paths and blobs, including intermediate versions, and pushes only the validated SHA. The scanner blocks unsafe symlinks, submodules, configured protected paths, large objects and secret findings. Scanner problems fail closed. Use narrow, trusted exceptions for verified non-secret fixtures. Taskfeed never force-pushes or deploys.

Taskfeed holds capacity for execution that may be active. A lease is a writer fence. Permission waits, missing provider records and interrupt acknowledgements do not prove inactivity. The private local database contains prompts and operational metadata and should remain accessible only to the OpenCode service account.
