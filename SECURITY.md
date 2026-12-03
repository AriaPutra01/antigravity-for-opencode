# Security policy

## Reporting a vulnerability

Use private vulnerability reporting on
[this repository](https://github.com/AriaPutra01/antigravity-for-opencode/security/advisories/new)
when available. If it is unavailable, open an issue without exploit details and
ask to coordinate privately. Include the affected commit, impact, and a
non-destructive reproduction. Do not include credentials, tokens, or private code.

## Security boundaries

- OpenCode's per-file permissions do not mediate operations inside the external
  `agy` process. Approving an edit delegates access to the workspace, not to a
  reviewed list of files.
- Read-only and edit configurations are not an OS sandbox. Configured Antigravity
  tools and MCP servers may have capabilities beyond the plugin's own settings.
- Edit and background-job cancellation require approval. An interrupted or failed
  job can leave partial edits, and a warning may not be delivered if the server
  stops. Always inspect the workspace and diff.
- Job tasks, output, and diagnostics can contain sensitive data and persist locally.
  The plugin creates private job directories scoped to the canonical workspace.
- Repository content, model responses, and tool output are untrusted. Verify
  findings, diffs, and tests independently.

The plugin calls the official `agy` runtime and does not extract credentials.
For issues in `agy` itself, contact its maintainers.
