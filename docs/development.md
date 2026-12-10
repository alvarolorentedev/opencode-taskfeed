# Development

## Architecture and ownership

- OpenCode owns agents, sessions, permissions, models and tools.
- Taskfeed owns GitHub discovery, authorization evidence, job state, worktree isolation, publication, approval validation and recovery.
- GitHub is the source of truth for requirements and external decisions. Native Taskfeed storage owns execution ownership and recovery.
- Only `.taskfeed.yaml` version 3 is read from the canonical checkout. Initial executions capture policy from their fetched remote base. A retry or review iteration can adopt a changed policy when the worktree matches the canonical project. Active and unresolved provider executions retain their recorded context. A worktree cannot grant additional execution policy.
- The canonical checkout owns the scheduler. Worktree locations are observers and optional Flowgraph RPC workers.
- Flowgraph is optional and experimental. The native agent workflow must install and run without it.

### Modules

| Module | Responsibility |
|---|---|
| `src/core/` | Portable contracts, job state, approval parsing and comment rendering. No adapter imports. |
| `src/config/` | Strict configuration schema and canonical-checkout loading. |
| `src/sources/github/` | GitHub discovery, admission authorization, comments, pull requests and publication reads. |
| `src/executors/native/` | Native OpenCode sessions, deterministic prompts, trust snapshots and execution inspection. |
| `src/executors/flowgraph/` | Experimental Flowgraph RPC integration, worker fencing and trusted-context checks. |
| `src/workspaces/` | Worktree creation/cleanup and full-history publication scanning. |
| `src/storage/` | Durable job state, capacity fencing and local filesystem locks. |
| `src/runtime/` | Scheduler engine, service lifecycle, RPC and recovery. |
| `src/tui.tsx` | Native OpenCode TUI page. |

## Local development

```sh
bun install
bun run typecheck
bun run test
bun run build
bun run verify:pack
```

`bun run build` performs the version consistency check and typechecks the
package. There is no bundled CLI or portable runtime: OpenCode loads the
TypeScript plugin source.

Taskfeed needs `git` and GitHub credentials (`GITHUB_TOKEN`, `GH_TOKEN` or a
Git credential helper) for real operation. Unit and integration tests use
fakes and temporary Git repositories and make no paid model calls.

## Test commands

```sh
bun run test                 # deterministic unit and integration suites
bun run test:unit
bun run test:integration

bun run test:real:native     # real OpenCode, mock provider, native workflow only
bun run test:real:flowgraph  # experimental Flowgraph coverage
RUN_REAL_OPENCODE=1 bun run test:real  # both real OpenCode suites
bun run test:real:github     # opt-in disposable GitHub repository suite
```

### Native runtime integration

The native suite starts a real `opencode serve` against a temporary repository
and a deterministic OpenAI-compatible mock provider. It exercises issue
discovery, authorization, label consumption, an isolated worktree, real file
edits and commits, pull request publication, changes requested, rework in the same
session, approval of the exact new commit, restart recovery without duplicate
execution, waiting states and the manual/autonomous delivery combinations that
do not require Flowgraph. It uses no paid model quota.

```sh
bun run test:real:native
```

The mock model still performs real `bash` file edits and commits. Success means
the OpenCode provider, session, permission, storage and worktree boundaries were
actually exercised; it does not claim real-model quality.

### Experimental Flowgraph integration

Flowgraph coverage resolves the plugin from `../opencode-flowgraph` or
`FLOWGRAPH_PLUGIN`. Real Flowgraph verification is required before a release:
workflow execution, provider-owned human gates, waiting capacity, automatic
continuation, interruptions and no-change completion.

```sh
FLOWGRAPH_PLUGIN=/path/to/opencode-flowgraph bun run test:real:flowgraph
```

### Real disposable GitHub repository

This suite is opt-in, requires a disposable repository allowlist, and must never
target a production repository. It is required evidence before a release; it
is not run automatically by CI.

```sh
RUN_REAL_GITHUB=1 \
TASKFEED_TEST_REPOSITORY=owner/disposable-repo \
TASKFEED_GITHUB_ALLOWLIST=owner/disposable-repo \
bun run test:real:github
```

Do not execute this suite without an explicitly authorized test repository.
The suite creates an issue and label, exercises GitHub comment routing and
multiple rework iterations, and merges the PR into a temporary base branch.
It cleans up its branches and label and closes the test issue. The combined suite also runs real OpenCode and Flowgraph against the same live GitHub repository. It verifies the empty draft, promotion, two review continuations and delivery on one PR. Its deterministic model endpoint requires no model account or paid quota.

## Package verification

`bun run verify:pack` packs the actual npm artifact, installs the tarball into
a clean consumer, and verifies:

- package name and version;
- public exports and native server/TUI/RPC entry points;
- required runtime dependencies and absence of Flowgraph;
- automation and publication defaults remain disabled;
- no tests, local state, worktrees, development scripts, credentials or
  machine configuration are packed.

To load the packed plugin in a real OpenCode server:

```sh
OPENCODE_BIN=/path/to/opencode bun run verify:pack
```

That smoke starts the supported OpenCode version, loads the installed tarball
without Flowgraph, calls the Taskfeed snapshot RPC and confirms automation is
disabled. Without `OPENCODE_BIN`, packaging structure is verified and the load
smoke is reported as skipped.

## Continuous integration

`.github/workflows/ci.yml` runs on GitHub-hosted Ubuntu with Bun 1.4.4 and
Node 22, read-only repository permissions and superseded-run cancellation:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run build
bun run verify:pack
```

CI does not run real model, Flowgraph or GitHub mutation suites, require
production GitHub credentials, or publish packages. GitHub Actions exist only
to develop and release Taskfeed itself; Taskfeed runtime automation never
depends on GitHub Actions.

## Releasing

Releases publish from GitHub Actions with npm Trusted Publishing (OIDC). There is
no long-lived npm token or `NPM_TOKEN` fallback.

Prerequisites:

- public GitHub repository;
- npm CLI **11.5.1+** (the workflow installs the latest npm);
- Node **22.14+** locally for npm publishing;
- npm account with 2FA enabled.

The package version, `src/version.ts`, the Git tag and the npm dist-tag are
validated by `scripts/release.ts`. `bun run check:version` fails when they drift.

### First publish (one-time bootstrap)

Trusted publishing can only be configured after the package exists on npm.
Bootstrap `0.1.0-alpha.1` once from a clean checkout:

```sh
npm login
npm publish --access public --tag next
```

`prepublishOnly` runs the full check and packed-install verification. The
bootstrap publication has no OIDC provenance; that is expected.

Then configure the trusted publisher at
`https://www.npmjs.com/package/@alvarolorentedev/opencode-taskfeed`:

1. Open **Settings** → **Trusted Publisher**.
2. Choose **GitHub Actions**.
3. Enter:
   - **Organization or user:** `alvarolorentedev`
   - **Repository:** `opencode-taskfeed`
   - **Workflow filename:** `release.yml`
   - **Environment name:** leave blank
   - **Allowed actions:** enable **Allow npm publish**
4. Save.

With npm CLI 11.15+:

```sh
npm trust github @alvarolorentedev/opencode-taskfeed \
  --repo alvarolorentedev/opencode-taskfeed \
  --file release.yml \
  --allow-publish
```

Verify:

```sh
npm trust list @alvarolorentedev/opencode-taskfeed
```

After the trusted publisher works, optionally require 2FA and disallow token
publishing in the package's **Publishing access** settings.

### Validate trusted publishing

A new trusted publisher must complete a successful OIDC publish within **2
days**. Bump to the next prerelease, commit, tag, and push the tag:

```sh
# edit package.json and src/version.ts to 0.1.0-alpha.7
bun run check:version
git add package.json src/version.ts docs/releases
git commit -m "release: v0.1.0-alpha.7"
git push
git tag v0.1.0-alpha.7
git push origin v0.1.0-alpha.7
```

The tag must match both versions exactly:

- tag `v0.1.0-alpha.1` → version `0.1.0-alpha.1`

### Prerelease versus stable

| Version | npm dist-tag | GitHub release |
|---|---|---|
| `0.1.0-alpha.1` | `next` | Prerelease |
| `0.1.0-alpha.2` | `next` | Prerelease |
| `0.1.0-alpha.3` | `next` | Prerelease |
| `0.1.0-alpha.4` | `next` | Prerelease |
| `0.1.0-alpha.5` | `next` | Prerelease |
| `0.1.0-alpha.6` | `next` | Prerelease |
| `0.1.0-alpha.7` | `next` | Prerelease |
| `0.1.0-beta.1` | `next` | Prerelease |
| `0.1.0` | `latest` | Stable |
| `0.1.1` | `latest` | Stable |
| `0.2.0` | `latest` | Stable |
| `0.3.0` | `latest` | Stable |
| `0.4.0` | `latest` | Stable |
| `0.4.1` | `latest` | Stable |
| `0.4.2` | `latest` | Stable |
| `0.5.0` | `latest` | Stable |
| `0.5.1` | `latest` | Stable |
| `0.5.2` | `latest` | Stable |
| `0.7.0` | `latest` | Stable |
| `0.7.1` | `latest` | Stable |
| `0.7.2` | `latest` | Stable |
| `0.7.3` | `latest` | Stable |
| `0.7.4` | `latest` | Stable |
| `0.7.5` | `latest` | Stable |

A prerelease never moves the `latest` dist-tag. The release workflow reads
`docs/releases/<tag>.md` and falls back to generated notes. It creates the
GitHub release with `--prerelease` for prerelease versions.

Do not move or republish an existing tag. If the exact version already exists,
the workflow does not publish it, verifies the recorded `gitHead` when GitHub
provides one, and still creates the GitHub release when appropriate. A skipped
publication explicitly reports that OIDC was not exercised.

If the package is missing from npm, the workflow stops with the bootstrap
instructions. Authentication, connectivity and registry errors are reported as
errors, never as proof that the package is unpublished.

### Release process

```sh
# 1. Bump the version in package.json and src/version.ts, and add
#    docs/releases/v<version>.md
bun run check:version
bun run check
bun run verify:pack

# 2. Commit the release
git add package.json src/version.ts docs/releases
git commit -m "release: v<version>"
git push

# 3. Tag and push
git tag v<version>
git push origin v<version>
```

The workflow validates the tag, installs with the frozen lockfile, runs
typecheck, tests, build and packed-install verification, publishes with OIDC,
and creates the GitHub release.

### Verify

```sh
npm view @alvarolorentedev/opencode-taskfeed version
npm view @alvarolorentedev/opencode-taskfeed dist-tags
npm audit signatures
```

### Versioning and compatibility

- Use semantic versioning. Keep the plugin ID `taskfeed`, storage namespace and
  RPC identifiers stable.
- The peer range is currently `@opencode/plugin` 2.3.2 with OpenCode 2.3.x.
- A breaking RPC, configuration or job-state change is a major version.
- Prefer `npm deprecate` over unpublishing.

### Rollback

Publish a fixed version and deprecate the broken one:

```sh
npm deprecate @alvarolorentedev/opencode-taskfeed@0.1.0-alpha.2 "Broken prerelease; use 0.1.0-alpha.6"
```

Do not rewrite tags. The workflow publishes exactly the tagged commit.

### Troubleshooting

- **`ENEEDAUTH`**: the trusted publisher fields do not match the workflow
  exactly. Check repository, workflow filename and `id-token: write`.
- **Provenance missing**: the repository must be public and the publish must use
  OIDC.
- **Configuration expired**: recreate the trusted publisher and publish within
  2 days.
- **Wrong package version**: tag, `package.json` and `src/version.ts` must match.
- **`latest` moved to a prerelease**: this should be impossible through the
  workflow; inspect the dist-tags and deprecate the bad version rather than
  rewriting tags.

## Scope restriction

Workflow files must be available at the execution location. A new run can use
a changed workflow when the worktree hash matches the canonical project via
Flowgraph RPC. The worktree worker rechecks the authorized workflow and
OpenCode policy immediately before starting. Flowgraph owns human gates,
routing and deadlines.
