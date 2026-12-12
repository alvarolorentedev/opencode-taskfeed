# Development

Use Bun 1.4 and Node 22.13 or later for development. The packaged OpenCode V2 host also needs a runtime with `node:sqlite`. The real tests load Taskfeed inside OpenCode and exercise the embedded database.

```sh
bun install --frozen-lockfile
bun run check
bun run build
OPENCODE_BIN="$(command -v opencode)" bun run verify:pack
bun run test:real:native
bun run test:real:flowgraph
```

Real OpenCode tests use isolated repositories, an isolated OpenCode state directory and a mock model. Set `OPENCODE_BIN` to a supported binary and `FLOWGRAPH_PLUGIN` to a checkout or install with the documented public RPC. The normal deterministic suite does not use a model or reach GitHub.

Use only an explicitly authorized disposable GitHub repository for the live suite.

```sh
RUN_REAL_GITHUB=1 TASKFEED_TEST_REPOSITORY=owner/disposable-repo \
  TASKFEED_GITHUB_ALLOWLIST=owner/disposable-repo bun run test:real:github
```

The live suite uses temporary refs, issue and PR artifacts, and branch protection scoped to the temporary base. Set `TASKFEED_GITHUB_REVIEW_TOKEN` to enable the positive protected-merge scenario with a separately authenticated reviewer that has write access to the playground. Keep release tags and deployment out of development runs.

## Releasing

Releases publish from GitHub Actions with npm Trusted Publishing (OIDC). There is
no long-lived npm token or `NPM_TOKEN` fallback.

| Channel | npm dist-tag | GitHub release | Moved by |
|---|---|---|---|
| Candidate | `next` | Prerelease | `release.yml` on package-affecting `main` pushes |
| Stable | `latest` | Stable | `promote.yml`, dispatched with an exact version |

Candidates use ordinary immutable SemVer versions. `next` is not a
prerelease-only tag: every validated candidate is published to `next` and marked
as a GitHub prerelease until a maintainer promotes it. Stable users stay on
`latest` until then.

Prerequisites:

- public GitHub repository;
- npm CLI **11.21+** (11.x) or **12.2+** (12.x) for OIDC dist-tag operations
  (the workflows install the latest npm);
- Node **22.13+** locally; the workflows use Node 24;
- npm account with 2FA enabled.

`bun run check:version` fails when `package.json` and `src/version.ts` drift.
Git tags are immutable release records; `scripts/release.ts` reads them when it
allocates the next candidate.

### Trusted publishers (one-time setup)

Trusted publishing can only be configured after the package exists on npm. If
the package is missing, bootstrap once from a clean checkout:

```sh
npm login
npm publish --access public --tag next
```

`prepublishOnly` refuses any local publish that is not `--tag next`.

Then configure two trusted publishers at
`https://www.npmjs.com/package/@alvarolorentedev/opencode-taskfeed`
(**Settings** → **Trusted Publisher** → **GitHub Actions**):

1. Candidate publisher:
   - **Organization or user:** `alvarolorentedev`
   - **Repository:** `opencode-taskfeed`
   - **Workflow filename:** `release.yml`
   - **Environment name:** leave blank
   - **Allowed actions:** enable **Allow npm publish**
2. Promotion publisher:
   - **Workflow filename:** `promote.yml`
   - **Allowed actions:** enable **Allow npm dist-tag**

With npm CLI 11.15+:

```sh
npm trust github @alvarolorentedev/opencode-taskfeed \
  --repo alvarolorentedev/opencode-taskfeed \
  --file release.yml \
  --allow-publish
npm trust github @alvarolorentedev/opencode-taskfeed \
  --repo alvarolorentedev/opencode-taskfeed \
  --file promote.yml \
  --allow-dist-tag
```

Verify with `npm trust list @alvarolorentedev/opencode-taskfeed`. A new trusted
publisher must complete a successful OIDC operation within **2 days**. If the
maintainer configures a deployment environment for approvals, add the same
`environment:` to the workflow job; none is required by default.

### Candidate releases

`release.yml` runs on pushes to `main` that touch `src/**`, `scripts/**`,
`package.json`, `bun.lock`, `tsconfig.json` or `vite.gui.config.ts`, and on manual
dispatch. It:

1. checks out the newest `main` commit and skips when no package-affecting
   change is unreleased since the last `v*` tag;
2. allocates the next SemVer version (patch by default; dispatch `bump` for minor
   or major);
3. runs the existing typecheck, tests, build and packed-install verification;
4. packs once, publishes that exact tarball to `next` with provenance, records
   the immutable `v<version>` tag and creates a GitHub prerelease with a
   `release-manifest.json` asset (version, source SHA, tarball integrity).

Runs are serialized in the `npm-release` concurrency group and always release
the newest `main` commit, so accumulated merges are not lost. The workflow never
writes to a branch, force-pushes or moves a tag. It refuses to move `next`
backwards and verifies `latest` did not change.

Tag protection must allow the workflow to create new `v*` tags. It never moves
or deletes an existing tag; a tag that already points at a different source
fails the run. Repository branch protection is unaffected because candidates do
not push to a branch.

Manual recovery: **Actions** → **Release candidate** → **Run workflow**, with a
bump or an exact `version` that is known or newer than every published version.
When `HEAD` already carries a release tag, pass that exact version. A retry of
an existing version verifies the tarball integrity and the recorded source
instead of republishing. The source comes from the immutable `v<version>` tag,
or from the signed npm provenance attestation when publication succeeded but
the tag push did not. When neither record exists the run fails closed; it never
rebuilds a published version from a newer `main` tip.

A recovery run releases the version it recovered, not newer merges that arrived
meanwhile. It reports `follow_up=true` in that case, and
`bun run scripts/release.ts assert-complete --source <sha>` fails while newer
package-affecting commits exist on `main` (the fetched `origin/main`, or an
explicit `--main <sha>`). Run the workflow again without an exact version
afterwards so the newest main commit gets its own candidate.

Versions are injected at build time rather than committed. A `v<version>` tag
therefore points at the source commit whose build produced that version, and
`package.json` at the tag still shows the previous version. The
`release-manifest.json` asset is the authoritative version record for the tag.

If the package is missing from npm, the workflow stops with the bootstrap
instructions. Authentication, connectivity and registry errors are reported as
errors, never as proof that the package is unpublished.

### Stable promotion

Run **Actions** → **Promote stable** → **Run workflow** from `main` with the
exact version. `promote.yml`:

1. downloads the candidate's `release-manifest.json`;
2. verifies the version is published, its registry integrity and source
   (`gitHead` or the signed provenance commit) match the manifest, and the
   source SHA is on `main`;
3. refuses unknown, unverified or lower versions;
4. runs `npm dist-tag add @alvarolorentedev/opencode-taskfeed@VERSION latest`,
   keeps `next` unchanged and verifies both tags;
5. marks the GitHub release stable.

It does not rebuild, republish or bump the version. If the dist-tag move
succeeded but the GitHub release edit failed, re-run the same version: the move
is idempotent. There is no implicit rollback; a downgrade needs separate
explicit authorization.

### Consumers

- Dogfooding: `npm install @alvarolorentedev/opencode-taskfeed@next`
- Reproducible installs: pin the exact version, for example
  `@alvarolorentedev/opencode-taskfeed@2.0.0`

Dist-tags only control the default resolution. A normal SemVer range such as
`^2.0.0` can resolve a candidate that was published to `next` even while
`latest` is unchanged, because npm resolves ranges against all published
versions. Use an exact pin when that matters.

### Verify

```sh
npm view @alvarolorentedev/opencode-taskfeed dist-tags
npm view @alvarolorentedev/opencode-taskfeed versions
npm audit signatures
```

Do not rewrite tags. `latest` is never moved backwards by the workflows. To
deprecate a broken version instead:

```sh
npm deprecate @alvarolorentedev/opencode-taskfeed@2.0.0 "Broken candidate; use 2.0.1"
```

### Troubleshooting

- **`ENEEDAUTH`**: the trusted publisher fields do not match the workflow
  exactly. Check repository, workflow filename and `id-token: write`.
- **Provenance missing**: the repository must be public and the publish must use
  OIDC.
- **Configuration expired**: recreate the trusted publisher and publish within
  2 days.
- **Wrong package version**: `package.json` and `src/version.ts` must match.
- **`next` moved backwards**: this should be impossible through the workflows;
  inspect the dist-tags and deprecate the bad version rather than rewriting tags.
- **Promotion refused**: the version must be published, have a matching release
  manifest, come from `main` and be at least the current `latest`.
