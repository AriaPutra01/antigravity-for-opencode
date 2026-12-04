# Antigravity for OpenCode

This experimental OpenCode v2 plugin delegates read-only analysis, approved
workspace edits, implementation handoffs, media digests, cost comparisons, and
background jobs to the existing `agy` wrappers. Install and authenticate the
official `agy` CLI first.

Add the **absolute path** to this `opencode` directory to your project's or global
`opencode.jsonc`:

```jsonc
{
  "plugins": ["/absolute/path/to/antigravity-for-opencode/opencode"],
  "permissions": [
    { "action": "agy_delegate", "resource": "*", "effect": "ask" },
    { "action": "agy_edit", "resource": "*", "effect": "ask" },
    { "action": "agy_job", "resource": "*", "effect": "ask" },
    { "action": "agy_job_cancel", "resource": "*", "effect": "ask" },
    { "action": "agy_handoff", "resource": "*", "effect": "ask" },
    { "action": "agy_media", "resource": "*", "effect": "ask" },
    { "action": "agy_cost_compare", "resource": "*", "effect": "ask" },
    { "action": "agy_migrate", "resource": "*", "effect": "ask" }
  ]
}
```

Restart the OpenCode server, then use `/agy-delegate explain the authentication flow`.
The registered `agy_delegate` tool can also be invoked directly. `/agy-doctor` runs the
health check and reports the `agy` version, auth route, and plugin version.
For a diff review, have OpenCode obtain the diff and include it in the delegated
task: read-only `agy` cannot run `git diff` itself.

Use `/agy-edit <task>` to delegate workspace file edits. Each edit delegation asks
for approval, including the workspace path and task. OpenCode must review the diff
and run relevant tests, including after errors or cancellation: files may already
have changed. The plugin uses `--mode accept-edits`, denies `command(*)`, and
instructs `agy` not to run commands. This requires `agy` 1.5.7 or later. A dedicated
branch or worktree is recommended.

On cancellation, the plugin records a warning in the session inbox without
automatically restarting the agent. The process may still be stopping; inspect the
workspace and diff before continuing. If the server stops or cannot save the
warning, it may not appear; always check after an interruption.

These settings are not an OS sandbox. OpenCode's individual file-edit permissions
do not mediate writes inside `agy`; configured external tools or MCP servers may
have their own capabilities. Only approve tasks and workspaces you trust.

Use `/agy-job` to start a background read-only task or an approved edit, list jobs,
check status, collect a result, or cancel by full job ID. Jobs belong to the current
canonical workspace and continue independently of the session; do not poll them.
Cancellation requires approval. Edit jobs may leave changes after failure or
cancellation: inspect the diff and run tests. If starting a job is interrupted,
list jobs before retrying because a job may already exist.

Job output, diagnostics, and the first 200 characters of the task are saved in
private directories under `${XDG_STATE_HOME:-~/.local/state}/antigravity-opencode/jobs`.
They remain on disk after collection and may contain sensitive data. A task is
limited to 32,000 UTF-8 bytes. Long jobs are for interactive sessions with a later
turn to collect the result.

The `handoff`, `media`, `cost_compare`, `trace`, and `migrate` tools expose the
remaining scripts. `handoff` edits, runs the repository verification command, and
allows one fix-up; use a worktree and inspect the diff and test output. `media` sends
an audio, video, or image file to `agy` and writes the full transcript to a file.
`cost_compare` measures a delegation against the conductor. `trace` reads a recorded
transcript. `migrate` is a dry run unless `apply` is true; review the plan before
applying. All except `trace` require approval.

The wrapper passes the current OpenCode location as the `agy` workspace and requests
`--read-only` and `--digest`. The permission prompt authorizes sending the task and
repository context to `agy`; OpenCode's per-file read rules do not mediate reads made
inside the external `agy` process. Review your Antigravity settings and only delegate
repositories and data you are willing to share with its configured provider.
Read-only is an `agy` permission configuration, not an OS sandbox.

OpenCode delegations do not read Claude plugin settings or inherit
`CLAUDE_PLUGIN_OPTION_*` values. If an earlier version relied on those values,
choose the tier explicitly instead; other Claude-specific plugin options no longer
apply. No credentials are copied into OpenCode. Verify returned findings
independently. Output is capped at 32,000 characters per stream. Use
`node --test tests/test-opencode.mjs` for the plugin's offline tests.
