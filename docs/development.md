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
