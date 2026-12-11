# Playground

Use a disposable repository. Copy the v4 example and configure an existing OpenCode agent, the enqueue login and a separate reviewer. Enable scheduling and publication explicitly after checking the repository and credentials.

Create an issue, apply the ready label, and wait for the real candidate PR. Use a native GitHub changes-requested review and verify the next commit on the same PR. Approve only that new head. The [live GitHub command](../../docs/development.md) uses isolated test refs and keeps the default branch untouched.
