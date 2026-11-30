# Headless operation

Persistent OpenCode service, no TUI required.

```jsonc title="opencode.jsonc"
{
  "plugins": ["@alvarolorentedev/opencode-taskfeed@0.1.0-alpha.1"],
  "experimental": {
    "location_idle_timeout": false
  }
}
```

```sh
opencode serve
```

Activate the repository location once:

```sh
opencode api POST /api/session \
  --data '{"location":{"directory":"/absolute/path/to/repo"}}'
```

A session only activates the location; it does not need a prompt or model call. Taskfeed's scheduler runs in the server without a TUI. If you use Flowgraph, install/configure it globally or commit the plugin config so worktree locations can load it.
