# Contributing

Issues and pull requests are welcome. Describe the problem, expected behavior,
and relevant OpenCode and `agy` versions without sharing private code or tokens.

## Setup

Use OpenCode v2, Node.js, Bash, Python 3, and an authenticated official `agy` CLI.
Follow the local installation instructions in [README.md](README.md).

## Checks

```bash
node --test tests/test-opencode.mjs
node --test tests/test-wrapper.mjs
bash tests/run-tests.sh
shellcheck --severity=error scripts/*.sh tests/*.sh tests/fixtures/legacy/*.sh
```

The tests use a stub `agy` and do not need network access or credentials. The
upstream shell suite still includes legacy Claude integration checks during the
staged cleanup; do not remove shared-wrapper coverage when separating them.
GitHub does not start this workflow on push in this fork, so run it manually after
pushing: `gh workflow run CI --ref master` (or use the Actions tab).
CI runs the suites on Linux and macOS. Shell code must remain compatible with
macOS Bash 3.2 and BSD utilities.

For behavioral changes, include focused regression tests and document permission
or compatibility changes. Review edits and cancellation behavior, including partial
changes left on disk. Never commit credentials or real user data.

Contributions are licensed under the [MIT License](LICENSE).
