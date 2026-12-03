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

The `hooks`, `delegate subagent guardrail`, and Claude plugin contract sections
test the legacy adapter rather than OpenCode. The upstream suite also references
legacy adapter paths in documentation checks and a small number of version-specific
tests. Do not delete the adapter files until those references are separated without
dropping shared assertions.

CI also runs the upstream suite on macOS with Bash 3.2. Keep that platform coverage
when changing the suite. Locally, the upstream changelog placement check skips when
there is no pull-request base.
