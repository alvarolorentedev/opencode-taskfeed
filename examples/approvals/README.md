# GitHub pull request reviews

Set `publication.enabled: true` and set `delivery.reviewers` to the GitHub logins allowed to request rework and authorize delivery. Use a native `CHANGES_REQUESTED` review or post `/taskfeed rework` with the full reviewed commit SHA and corrections. To authorize delivery, post `/taskfeed complete` with the full reviewed commit SHA. GitHub enforces required reviews, checks, and repository rules. See [integrations](../../docs/integrations.md).
