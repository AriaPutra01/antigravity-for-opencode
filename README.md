# Antigravity for OpenCode

Delegate repository analysis or approved file edits from OpenCode to the official
Antigravity CLI (`agy`). OpenCode remains responsible for reviewing the result and
running tests.

> **Status: experimental MVP.** The OpenCode integration supports synchronous
> read-only and edit delegation, plus background jobs. It has not been published as
> an npm package; install it from a local checkout.

## Requirements

- OpenCode v2.
- The official Antigravity CLI, installed and authenticated. Workspace edit mode
  requires `agy` 1.5.7 or newer.
- macOS, Linux, or WSL. Native Windows is not a supported headless target.

## Installation

Clone this repository and merge the following entries into your project or global
`opencode.jsonc`. Replace the path with the **absolute path** to the checkout.
Keep your existing configuration entries.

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

Restart the OpenCode server after configuring the plugin.

## Usage

| Command | Purpose |
| --- | --- |
| `/agy-delegate <task>` | Read-only analysis. |
| `/agy-edit <task>` | File edits after explicit approval. |
| `/agy-job <request>` | Start, list, inspect, collect, or cancel a background job. |
| `/agy-doctor` | Check the `agy` CLI, authentication, and plugin setup. |
| `/agy-migrate <request>` | Plan or apply a Claude Code to Antigravity migration. |

For example:

```text
/agy-delegate Explain the authentication flow and cite the files.
/agy-edit Update the parser to reject empty names.
/agy-job Start a read-only analysis of the caching layer.
/agy-doctor
/agy-migrate Plan the migration without writing anything.
```

The `delegate` and `edit` tools accept an optional `timeout` such as `90s`, `5m`,
or `0` (default `5m`); background jobs default to `25m`.

The remaining tools are invoked by the agent directly: `handoff` (implement, verify,
one fix-up), `media` (audio/video/image digest), `cost_compare` (measured
delegation), `trace` (read a recorded transcript), and `migrate` (Claude Code
migration plan). `handoff` defaults to `120m`, `media` to `15m`, and `migrate` is a
dry run unless `apply` is true.

When a background job starts, retain its full ID. Ask `/agy-job` to check its
status, collect the result, or cancel it. Do not wait or poll. Background jobs
continue independently of the session and are intended for interactive use.

## Safety and privacy

- `agy` operates as an external process. OpenCode's per-file permissions do not
  mediate its reads or writes. Only approve tasks and workspaces you trust.
- Read-only and edit settings are not an OS sandbox. Configured external tools or
  MCP servers may have their own capabilities.
- Edit delegations and job cancellations require approval. Inspect the workspace
  and diff, including after failure or cancellation; edits can remain. Run tests
  independently.
- `handoff` also runs the repository verification command and may apply one fix-up;
  `media` sends the file to `agy`; `migrate` writes only with `apply`. Review each
  result before continuing.
- Background job output, diagnostics, and the first 200 characters of the task are
  stored in private local directories and remain there after collection.
- Authentication remains inside the official `agy` runtime. Do not extract or
  share credentials or use the harness as a raw model proxy. See the
  [Antigravity terms](https://antigravity.google/terms).

See [OpenCode integration details](opencode/README.md) for the job storage path,
configuration behavior, and cancellation limitations.

## Documentation

- [Troubleshooting](docs/TROUBLESHOOTING.md) — `agy` authentication routes, timeouts,
  exit codes, Windows/WSL problems, and background jobs.
- [Migration reference](docs/MIGRATION.md) — `agy-migrate` layout and compatibility matrix.

The rest of `docs/` (`AB-RESULTS.md`, `DEMO-KIT.md`, `POC-PLAYBOOK.md`) is upstream
benchmark and demo material about the former Claude Code plugin, kept for reference.

## Development

```bash
node --test tests/test-opencode.mjs
node --test tests/test-wrapper.mjs
bash tests/run-tests.sh
```

The first two suites independently exercise the OpenCode plugin and shared wrapper
with a stub CLI. The third retains the upstream regression tests and currently also
checks legacy Claude hooks while those dependencies are being separated.

## Attribution and license

This project is a fork of
[antigravity-for-claude-code](https://github.com/yuting0624/antigravity-for-claude-code).
The upstream copyright notice and MIT license are retained in [LICENSE](LICENSE).
