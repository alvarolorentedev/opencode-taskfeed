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

## Release candidates and promotion

Releases are owned by GitHub Actions. Taskfeed only delivers the merge; it has no release logic.

- `.github/workflows/release.yml` runs on package-affecting pushes to `main`. Under the shared lock it selects the newest `main` commit, validates, packs once, verifies that exact tarball, publishes it to npm with `--tag next --provenance --access public`, then creates an immutable `v<version>` tag and a GitHub prerelease. A source that does not descend from the source already on `next` is refused before any npm write, while an already-published version can still complete metadata. `latest` is checked before and after and must not move.
- `.github/workflows/promote.yml` is dispatched from trusted `main` with an exact version. It verifies the published tarball, the tag source on `main`, that the tag resolves to the source in the release body, and the integrity recorded in the tag, then runs `npm dist-tag add @alvarolorentedev/opencode-taskfeed@VERSION latest` without rebuilding. It leaves `next` unchanged and marks the matching GitHub release stable.
- Both workflows share the `npm-release` concurrency group with `queue: max`, so a pending candidate is not replaced by a later run. They never move tags, force-push, or write to a branch.

Ordinary SemVer candidates are published to `next`; there is no local `latest` publication path. `publishConfig.tag` is `next`, so an accidental `npm publish` still cannot move `latest`. Dogfood candidate builds and normal SemVer ranges can resolve them:

```sh
npm install @alvarolorentedev/opencode-taskfeed@next
```

For reproducible installs, pin the exact tested version. Promotion never rolls back; a downgrade needs separate explicit authorization.

### Version allocation and recovery

The candidate workflow takes the highest tagged or published version, plus `package.json`, and increments it. The default is a patch bump. Dispatching with `bump: minor` or `bump: major` selects that component, and a committed `package.json`/`src/version.ts` bump is preserved. An exact `version` input allows safe recovery; it must be unpublished or already published from the same SHA. A `source_sha` input publishes an existing `main` commit instead of the newest one.

Reruns are idempotent: a source already published to `next` reuses that version, its tag and release metadata are completed without a new registry write, and a version from another source or a mismatched tarball fails closed. Candidate recovery preserves an already promoted release's stable status. Because automatic runs select the newest `main` commit after acquiring the lock, queued merges publish the latest validated source rather than an older one, and a conflicting existing tag is rejected before publication.

### External setup

The repository uses npm trusted publishing, never long-lived tokens. Configure two trusted publishers for the package:

1. `release.yml` with environment `npm`, for the normal publish and provenance.
2. `promote.yml` with environment `npm` and **Allow npm dist-tag** enabled, for promotion only.

The `npm` environment can require maintainer approval in repository settings. Publishing runners are GitHub-hosted, with `contents: write` and `id-token: write` only. Use Node 24 with npm 11.21+ (11.x) or 12.2+ (12.x), which support OIDC dist-tag operations; the workflows install the latest npm before publishing.

See https://docs.npmjs.com/trusted-publishers/ for the current trusted-publisher fields.
