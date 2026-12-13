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

## Releases

Releases use [semantic-release](https://semantic-release.org/) with Conventional Commits and SemVer 2.0.0. There is one release model: commits on `main` decide the version, the notes and the publish. Do not bump `package.json`, hand-edit a changelog or choose a version manually.

| Commit | Release |
|---|---|
| `fix:` or `perf:` (including a dependency or runtime fix that reaches consumers) | patch |
| `feat:` | minor |
| `feat!:` or any type with a `BREAKING CHANGE:` footer | major |
| `docs:`, `test:`, `ci:`, `chore:`, `refactor:` without package-visible behavior | none |

Scopes are optional and describe the affected area, for example `fix(registry):`. A breaking change needs the `!` marker or a `BREAKING CHANGE:` footer and a migration note in the same pull request when the public API, configuration or CLI changes. Any public API, configuration or CLI behavior change updates its documentation in the same pull request; deprecate a public surface before removing it when a compatible path exists, and treat the removal as a breaking change. A dependency or security fix that affects consumers is a `fix:` (or the appropriate release-bearing type), not an internal chore.

`.github/workflows/release.yml` runs on package-affecting pushes to `main` and is the only candidate publisher. It checks out the newest `main`, lints the commits since the last release tag, installs, and runs semantic-release with the committed `main` history. The release branch is `{ name: "main", channel: "next" }`: candidates are ordinary immutable SemVer versions on npm `@next`, never `@latest`.

- semantic-release selects the version from the commits since the highest stable tag. `scripts/release.ts sync-version` writes that version and the source commit into `package.json` and `src/version.ts`; the prepare hook then runs `bun run check` and `bun run build`, so validation and the artifact use the selected version. The npm plugin packs the package once and `scripts/release.ts publish-candidate` runs `verify:pack` against that exact tarball, publishes it with `--tag next --provenance`, and refuses to republish an already published version unless its source and integrity match.
- npm may accept a publish before its metadata is readable. An accepted publish is not retried; the candidate is recorded and the draft release is still published. Pending availability is not reported as a failed publish.
- semantic-release creates and pushes `v<version>` at the tested source before the publish plugins run. The GitHub plugin runs before the publish hook and creates a draft release with generated notes and the verified tarball asset, so the exact tested bytes survive a failed publish. `scripts/release.ts record-release` aborts unless the remote tag still points at that source, adds `Source commit:` and `Registry integrity:` to the notes, and publishes the draft as a prerelease that is never GitHub Latest.
- `@semantic-release/git` is intentionally absent: releases never commit a version bump to `main` or bypass branch protection.

`.github/workflows/promote.yml` is dispatched manually from trusted `main` with an exact version. It verifies the release tag is on `main`, the release notes contain a source commit and registry integrity, the tag and npm `gitHead` agree with that source, npm serves that exact version with the recorded integrity, and the version is not a downgrade. It then runs `npm dist-tag add @alvarolorentedev/opencode-taskfeed@VERSION latest` without rebuilding or republishing, verifies `next` is unchanged, and marks the GitHub release stable. Promotion is idempotent: an equal `latest` is a no-op, so a partially completed run can be repeated.

### Interrupted releases

semantic-release pushes `v<version>` before the publish steps, and a run can stop after that push but before npm publishes, while the registry is still propagating metadata, or before the draft release is published. A rerun consumes no new commits because the tag already exists, so it cannot choose that version again. Never delete, move or force-push the tag, and never republish a version npm accepted.

The durable record of an interrupted candidate is the pushed tag plus the draft release the GitHub plugin creates before `npm publish`; the tag names the tested source and the draft holds the exact tested tarball. `scripts/release.ts publish-candidate` also writes `dist/release/candidate.json` with the version, source commit and tarball integrity before it calls `npm publish`.

Dispatch `release.yml` on `main` with `recover` set to the exact version to resume it. The recovery step downloads that tarball from the draft release and runs `recover-candidate`, which refuses unless the tag points at the recorded source, the tarball matches any recorded candidate metadata, and npm does not already serve a different version. It then publishes the same bytes with the tagged source, records the release metadata and publishes the draft; a version npm already accepted is reported as published and is never republished.

Without those facts, verify them manually:

1. `git rev-parse v<version>` matches the `Source commit:` recorded on the GitHub release.
2. `npm view @alvarolorentedev/opencode-taskfeed@<version> gitHead dist.integrity` matches that source and the recorded `Registry integrity:`.
3. A missing version right after an accepted publish is pending availability, not a failure. A confirmed `E404` after that is a failed publication.
4. If the version is published and verified, complete the release manually: add the `Source commit:` and `Registry integrity:` lines to the release notes, then `gh release edit v<version> --draft=false --prerelease --latest=false` (or `--prerelease=false` only if that exact version is already npm `latest`).

The `npm next` tag and GitHub release identity are preserved throughout; record the recovery outcome rather than reporting a successful release that did not complete.

### Channels and pins

```sh
npm install @alvarolorentedev/opencode-taskfeed@next    # newest tested candidate
npm install @alvarolorentedev/opencode-taskfeed@latest  # stable promotion
npm install @alvarolorentedev/opencode-taskfeed@2.2.3   # exact tested bytes
```

A range such as `^2.2.0` can resolve a candidate version even while `latest` is unchanged, because candidates are ordinary SemVer versions rather than prereleases. The `latest` tag names the promoted version; it does not hide other matching versions. Use `@next` deliberately for candidates, and pin an exact version for reproducible installs. Promotion never rolls back; a downgrade requires separate explicit authorization. Historical release notes remain attached to their original tags under `docs/releases/`.

### Commit enforcement

CI runs commitlint on the commits in a pull request, and the release workflow runs it on the commits between the last release tag and `main` before semantic-release. Taskfeed's native merge commits are ignored; the commits being merged must be conventional. A pull-request title alone is not enough because Taskfeed does not squash-merge.

### External setup

The repository uses npm trusted publishing, never long-lived tokens. Configure two trusted publishers for the package:

1. `release.yml` with environment `npm`, for candidate publication and provenance.
2. `promote.yml` with environment `npm` and **Allow npm dist-tag** enabled, for promotion only.

The `npm` environment can require maintainer approval in repository settings. Publishing runners are GitHub-hosted with `contents: write` and `id-token: write` only. `.releaserc.json` therefore disables the GitHub plugin's issue and pull-request comment hooks (`successCommentCondition` and `failCommentCondition`), which would otherwise need `issues: write` and `pull-requests: write`; release notes live on the GitHub release. Use Node 24 with the npm CLI pinned to `11.21.3` in both workflows; OIDC dist-tag operations need npm 11.21+ (11.x) or 12.2+ (12.x). See https://docs.npmjs.com/trusted-publishers/ for the current trusted-publisher fields.

### Migration baseline

Before the first automatic semantic-release run, reconcile the existing registry and Git release facts without creating or moving tags:

- npm `latest` and `next` are `2.2.3`; `v2.2.3` is tagged and its release exists but is not marked as a prerelease.
- `2.2.2` is published from `b7ae7fa` but has no Git tag or GitHub release.
- GitHub Latest still points at `v2.2.0` while npm `latest` is `2.2.3`.

semantic-release takes the highest stable reachable tag as its last release, so the first release after this change is `2.2.4` (or the next commit-driven version) and must be unused. A read-only semantic-release dry run of the committed history selects `2.2.4`, and neither npm versions nor Git tags contain it. A maintainer must decide whether to backfill the missing `v2.2.2` tag/release metadata and align GitHub Latest with npm `latest`; semantic-release and this repository do not invent or overwrite release identities.

### Flowgraph reference

This configuration is the reference implementation for Flowgraph releases: the same semantic-release plugins and `conventionalcommits` preset, a `main` branch with `channel: next`, a small exec hook for exact-tarball verification and publication, and a separate OIDC promotion workflow. Copy the pattern and keep only each project's identity checks; do not create a shared release package until two consumers need the same non-trivial behavior.

