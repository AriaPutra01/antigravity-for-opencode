# Test suites

Run all three suites:

```bash
node --test tests/test-opencode.mjs
node --test tests/test-wrapper.mjs
bash tests/run-tests.sh
```

- `test-opencode.mjs` tests OpenCode tools, permissions, workspace isolation,
  background jobs, and cancellation with stubbed `agy`.
- `test-wrapper.mjs` independently checks read-only settings, error signals,
  conflicting grants, path validation, the consumer OAuth guard, and doctor
  behavior without Claude adapter files.
- `run-tests.sh` is the upstream regression suite. It contains extensive shared
  wrapper checks **and** legacy Claude checks in one file. The smaller independent
  suite is not a replacement for it.

## Upstream suite map

The `agy-delegate.sh`, `agy-job.sh`, timeout, model fallback, structured output,
authentication, and consumer OAuth sections cover shared behavior and must remain
gated while the legacy tests are removed. Several later version-specific sections
mix shared assertions with Claude hook assertions; split those individually.

The `delegate subagent guardrail` and legacy hook contract sections test a historical
Claude hook fixture, not OpenCode. That fixture is isolated in `fixtures/legacy/` and
is not loaded by the plugin. Claude slash commands, agent, skills, hooks, and plugin
manifests have been removed from the product. Some version-specific upstream sections
still mix fixture assertions with shared-wrapper checks; split those before retiring
the legacy fixture.

CI also runs the upstream suite on macOS with Bash 3.2. Keep that platform coverage
when changing the suite. The upstream changelog placement fixtures still run, but
the pull-request comparison skips until the base branch has an OpenCode release
version in `opencode/package.json`.
