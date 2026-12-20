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

## Portable runtime tests

`tests/fixtures/portable-host.ts` is a minimal injected host for runtime tests: a host context with a custom harness, an in-memory `NativeBridge` that completes prompts, and fake source/delivery/workspace backends. `tests/integration/portable-runtime.test.ts` runs a task to a settled local outcome through it without OpenCode. `tests/unit/native-harness-adapter.test.ts` exercises the pinned `@alvarolorentedev/opencode-flowgraph` 3.6.0 shared native adapter directly (oversized prompt transport, permissions, cancellation, failure, restart, unknown admission, continuation/conflict) plus the Taskfeed runtime integration. `tests/integration/portable-workflow.test.ts` exercises the lazy portable FlowGraph runtime with a host-supplied workflow harness (success/failure, permission wait, cancellation, request-scoped recovery, workspace isolation and Taskfeed service integration). Real Git workspace tests use temporary repositories and cover standalone worktree creation/list/removal, recovery after restart and remote advances, conflict validation and safe cleanup. The architecture test checks that the transitive closure of the `./runtime` and `./workspaces` package exports contains no OpenCode SDK, RPC or UI modules. `bun run typecheck` also checks the native OpenCode Desktop Psychoscript GUI folder against `@opencode/plugin/gui-experimental/tsconfig.json` (contract 1.22); `tests/unit/gui-contract.test.ts` checks the manifest, export target, capability list, packaged GUI folder and absence of the retired Electron bundle, while `tests/unit/gui-runtime.test.ts` covers native host RPC, activation, dashboard, board and session-validation logic. `bun run verify:pack` also imports both portable exports from the packed consumer, checks the clean install without FlowGraph, type-checks the packed GUI folder, and runs the bundled `dist/codex-mcp.js` from a clean consumer directory under Node (MCP initialize, tools/list only tools, read-only status and clean shutdown). `tests/integration/codex-harness.test.ts` uses a fake Codex app-server for native agent/workflow execution, corrections, permissions, same-thread rework, restart recovery and shared SQLite hosts; `tests/integration/codex-mcp.test.ts` exercises the MCP tools and redaction; `tests/unit/codex-*.test.ts` cover metadata trust, host identity and the workflow wrapper. No live Codex install is used by the deterministic suite, so label any manual Codex plugin/install check separately.

## Engineering rules

Evaluate mature dependencies, native platform capabilities and existing SDKs before writing infrastructure. Adopt a dependency only when it removes a maintained responsibility; keep wrappers thin and delete replaced plumbing instead of keeping a parallel implementation. The durable job lifecycle is one authoritative XState v5 machine (`src/core/job.ts`); add or change lifecycle behavior through typed domain events, guards, assignments and selectors there, never by mutating stored job snapshots with ad-hoc patches. SQLite owns storage, revision CAS, leases, transactional capacity, settings and worker coordination, not independent lifecycle decisions. Keep Zod validation at untrusted and persisted boundaries.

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

- semantic-release selects the version from the commits since the highest stable tag. `scripts/release.ts sync-version` writes that version and the source commit into `package.json`, `src/version.ts`, `plugin.json` and `gui/plugin.toml`; the prepare hook then runs `bun run check` and `bun run build`, so validation and the artifact use the selected version. The npm plugin packs the package once and `scripts/release.ts publish-candidate` runs `verify:pack` against that exact tarball, publishes it with `--tag next --provenance`, and refuses to republish an already published version unless its source and integrity match.
- npm may accept a publish before its metadata is readable. An accepted publish is not retried. The candidate release record distinguishes `pending` (accepted, not yet visible) from a verified publish and from a failed one; the pending path never prints `next=` as if the registry had confirmed it.
- semantic-release creates and pushes `v<version>` at the tested source before the publish plugins run. The GitHub plugin runs before the publish hook and creates a draft release with generated notes and the verified tarball asset, so the exact tested bytes survive a failed publish. `scripts/release.ts record-release` refuses to continue unless the notes already record `Source commit:` and `Registry integrity:` and the remote tag still points at that source; it updates `Publish state:` and publishes the draft as a prerelease that is never GitHub Latest.
- `scripts/release.ts baseline-check` runs as the semantic-release verify condition. It resolves the tag to its commit (annotated and lightweight tags compare like npm `gitHead`) and fails closed when npm `latest` or `next` names a version whose Git tag is missing, points at a different source, or is not reachable from the release branch, so automatic releases cannot reuse a published version, invent a tag identity or diverge from the release branch.
- `@semantic-release/git` is intentionally absent: releases never commit a version bump to `main` or bypass branch protection.

`.github/workflows/promote.yml` is dispatched manually from trusted `main` with an exact version. It verifies the release tag is on `main`, the release notes contain a source commit and registry integrity, the tag and npm `gitHead` agree with that source, npm serves that exact version with the recorded integrity, and the version is not a downgrade. It then runs `npm dist-tag add @alvarolorentedev/opencode-taskfeed@VERSION latest` without rebuilding or republishing, verifies `next` is unchanged, and marks the GitHub release stable. Promotion is idempotent: an equal `latest` is a no-op, so a partially completed run can be repeated.

### Interrupted releases

semantic-release pushes `v<version>` before the publish steps, and a run can stop after that push but before npm publishes, while the registry is still propagating metadata, or before the draft release is published. A rerun consumes no new commits because the tag already exists, so it cannot choose that version again. Never delete, move or force-push the tag, and never republish a version npm accepted.

The durable record of an interrupted candidate is the pushed tag plus the GitHub release the GitHub plugin creates before `npm publish`; the tag names the tested source, the release holds the exact tested tarball, and its notes carry `Source commit:`, `Registry integrity:` and `Publish state:`. There is no runner-local candidate state: a fresh runner recovers entirely from the tag, the release notes and the attached tarball.

Before calling `npm publish`, `publish-candidate` writes `Publish state: attempted` to the release notes. The publish call captures both npm streams (some failures go to stdout) and forwards them; credentials are redacted before the evidence is used. On exit it records `accepted` when npm exited successfully (even if the registry is not visible yet) or when the published source and integrity verify, `rejected` only when the captured evidence shows a pre-acceptance rejection (`E400`, `E401`, `E402`, `E404`, `EOTP`, `ENEEDAUTH`, `EINVALIDPACKAGENAME`), and leaves `attempted` for every other nonzero or ambiguous outcome. A fake-npm boundary test in `tests/integration/release-publication.test.ts` proves a rejection resumes while transport failures and accepted-but-invisible publishes do not.

Dispatch `release.yml` on `main` with `recover` set to the exact version to resume it. The recovery step downloads that tarball from the release and runs `recover-candidate`, which refuses unless the tag points at the recorded source and the tarball matches the recorded integrity. It resumes publication only when no publish was accepted (`Publish state: rejected`, or `not-attempted` from an interruption before the publish step); `accepted` or `attempted` is verified from the registry for a bounded period and never republished. A fresh runner whose registry lookup is still delayed reports `pending=<version>` and fails that run rather than claiming availability. A version npm already accepted is reported as published and its metadata is completed without rebuilding or promoting.

Without those facts, verify them manually:

1. `git rev-list -n 1 v<version>` (or `git rev-parse 'v<version>^{}'`) matches the `Source commit:` recorded on the GitHub release.
2. `npm view @alvarolorentedev/opencode-taskfeed@<version> gitHead dist.integrity` matches that source and the recorded `Registry integrity:`.
3. A missing version right after an accepted publish is pending availability, not a failure. A confirmed `E404` after that is a failed publication.
4. If the version is published and verified, complete the release manually: add the `Source commit:`, `Registry integrity:` and `Publish state: accepted` lines to the release notes, then `gh release edit v<version> --draft=false --prerelease --latest=false` (or `--prerelease=false` only if that exact version is already npm `latest`).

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

Verified read-only on 2026-12-14 against the registry, `origin/main` and GitHub releases:

- npm `next` is `2.2.5`, published from `f67d6c46a8f6cb5b37aec35b5aecc3f0613cef41` with integrity `sha512-g1056PYMvHPEavMch1zjtFRruHalJcUgHdJkpA7628waTvpyPs1IZTE6tSiskgKp4slm8fokFVeQsXzsQwIEpA==`. That is the merge of pull request #56. There is no `v2.2.5` tag or GitHub release.
- npm `2.2.4` is published from `74d0a7c8b096b8f17fa3a1e0aa162aa94b227291` with integrity `sha512-A8nxbr/INU4HpVKhN0xhFis7f+0y5eiS+joOiNr/3EHdV9FUXMsSk6HyXyLbW1MA9iSXTOdnvOpg48WdjyV1jA==`; its tag and GitHub release are also missing.
- npm `latest` is `2.2.3`, published from `0d11f32f0b9e4a2f0179be44fa812aff693a142b` with integrity `sha512-VZixOUjR7Lk+YzJlCbsZ2ZoA9mSOyKBZhVmsHj5kS0KQaKfamT5PXDGQemAwdBHLNFM9awdCprRaJPiYSNG37g==`; `v2.2.3` is tagged at that commit and its GitHub release exists but is neither prerelease nor Latest.
- Git tags are `v2.2.0`, `v2.2.1` and `v2.2.3`. GitHub releases exist for those three; `v2.2.1` is a prerelease and GitHub Latest still points at `v2.2.0`.
- `2.2.2` is published from `b7ae7fa04a731c283390a0a7e17021713a376a46` with integrity `sha512-5TVper1KnajjI20SX/1y0meWMutGPOPWbDN/Kbd0G7UZCcjsGBb0ePiFtMKxIr9d+Y98zweM0AQCwY4sQbxmRw==` but has no tag or release.

The published candidates above have no tag, so the baseline is not ready. `bun run scripts/release.ts baseline-check` fails closed with `npm serves 2.2.5 from f67d6c46... but v2.2.5 is missing`. With those tags missing, the highest tag is `v2.2.3`, so the commit range would select `2.2.4`; npm already published `2.2.4` from a different source. `baseline-check` is the `verifyConditions` hook, so the run aborts before semantic-release analyzes commits, creates a tag or publishes. The check also requires the highest published tag commit to be reachable from the release branch. Pause merges during reconciliation and re-run the check immediately before enabling cutover.

Required metadata-only reconciliation by a maintainer, with no rebuild and no republish. Backfill the highest published version first; repeat for any lower published version that lacks metadata:

```sh
# 1. Backfill the missing tag at the already published source.
git tag -a v2.2.5 f67d6c46a8f6cb5b37aec35b5aecc3f0613cef41 -m 2.2.5
git push origin v2.2.5

# 2. Create the missing release from the verified identity, marked prerelease
#    and never GitHub Latest. Do not attach a new tarball.
gh release create v2.2.5 --verify-tag --prerelease --latest=false \
  --title v2.2.5 \
  --notes "Source commit: f67d6c46a8f6cb5b37aec35b5aecc3f0613cef41
Registry integrity: sha512-g1056PYMvHPEavMch1zjtFRruHalJcUgHdJkpA7628waTvpyPs1IZTE6tSiskgKp4slm8fokFVeQsXzsQwIEpA==
Publish state: accepted"
```

Then do the same for `v2.2.4` at `74d0a7c` and, optionally, `v2.2.2` at `b7ae7fa`; align GitHub Latest with npm `latest` when convenient. No tag is created more than once and no existing release identity is moved or overwritten.

Prove the reconciled baseline before enabling cutover with a throwaway clone. The tags are pushed only to the throwaway bare origin at `$tmp/origin`; no repository tag or release is touched. Route the GitHub transport URL at that origin so semantic-release's branch-up-to-date check is local; the GitHub plugin still reads the real repository through `GH_TOKEN`. semantic-release 25.0.9 skips `prepare` in dry-run mode, so no version file is rewritten, but a clone keeps the proof independent of the working checkout. A fresh clone has no `node_modules`, so install the locked dependencies before running the release scripts.

Actual read-only proof run on 2026-12-14 against `6811321` (the commit before the documentation update that records it):

```sh
tmp=$(mktemp -d)
git clone --no-hardlinks . "$tmp/clone"
git init --bare "$tmp/origin.git"
cd "$tmp/clone"
git checkout -B main <head under review>
git remote set-url origin "$tmp/origin.git"
git config --add url."$tmp/origin.git".insteadOf https://github.com/alvarolorentedev/opencode-taskfeed.git
git push origin main
bun run scripts/release.ts baseline-check
# release: npm serves 2.2.5 from f67d6c46a8f6cb5b37aec35b5aecc3f0613cef41 but v2.2.5 is missing; ...
git tag -a v2.2.4 74d0a7c8b096b8f17fa3a1e0aa162aa94b227291 -m 2.2.4
git tag -a v2.2.5 f67d6c46a8f6cb5b37aec35b5aecc3f0613cef41 -m 2.2.5
git push origin main --tags
bun install --frozen-lockfile
bun run scripts/release.ts baseline-check
# baseline: 2.2.5 is tagged at f67d6c46a8f6cb5b37aec35b5aecc3f0613cef41
GH_TOKEN="$(gh auth token)" bun run release --dry-run
# ... The next release version is 2.2.6
# ... Skip v2.2.6 tag creation in dry-run mode
# ... Published release 2.2.6 on next channel
# ... generated notes list the fixes since v2.2.5 under 2.2.6
npm view @alvarolorentedev/opencode-taskfeed@2.2.6 version
# npm error 404 No match found for version 2.2.6 => 2.2.6 is unused
```

The unreconciled run exits 1 before semantic-release analyzes commits; the reconciled run selects `2.2.6` and npm confirms it is unused. If `baseline-check` still fails, the tag is missing or points elsewhere, or its commit is not on `main`; do not enable cutover, and merging the pull request only leaves the automatic workflow failing closed before it tags or publishes. This repository does not create, move or overwrite release tags or releases as part of implementation.

### Flowgraph reference

This configuration is the reference implementation for Flowgraph releases: the same semantic-release plugins and `conventionalcommits` preset, a `main` branch with `channel: next`, a small exec hook for exact-tarball verification and publication, and a separate OIDC promotion workflow. Copy the pattern and keep only each project's identity checks; do not create a shared release package until two consumers need the same non-trivial behavior.

