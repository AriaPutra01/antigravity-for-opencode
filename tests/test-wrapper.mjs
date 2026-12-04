import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const delegate = fileURLToPath(new URL("../bin/agy-delegate", import.meta.url))

async function fixture(callback) {
  const dir = await mkdtemp(join(tmpdir(), "agy-wrapper-"))
  try {
    await writeFile(join(dir, "agy"), `#!/bin/sh
case "$1" in
  --help) printf '%s\\n' '--settings' '--print-timeout';;
  models) echo 'gemini-4-hydrogen-high';;
  *)
    printf '%s\\n' "$@" > "$STUB_ARGS"
    case "\${STUB_MODE:-success}" in
      success) echo 'stub result';;
      denied) echo 'command permission was auto-denied' >&2; exit 1;;
      auth) echo 'authentication required' >&2; exit 1;;
      quota) echo 'quota exhausted' >&2; exit 1;;
      timeout) echo 'deadline exceeded' >&2; exit 1;;
    esac;;
esac
`, { mode: 0o755 })
    const env = { ...process.env }
    for (const key of Object.keys(env)) {
      if (key.startsWith("AGY_") || key.startsWith("CLAUDE_PLUGIN_OPTION_")) delete env[key]
    }
    delete env.GEMINI_API_KEY
    Object.assign(env, {
      HOME: dir,
      PATH: `${dir}:/usr/bin:/bin`,
      CLAUDE_CONFIG_DIR: join(dir, "no-claude"),
      AGY_IGNORE_CLAUDE_CONFIG: "1",
      AGY_ADMIN_SETTINGS_PATH: join(dir, "no-admin-settings"),
      STUB_ARGS: join(dir, "args"),
    })
    const run = (args, extra = {}) => spawnSync(delegate, args, {
      cwd: dir, env: { ...env, ...extra }, encoding: "utf8", timeout: 15000,
    })
    await callback({ dir, env, run })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test("shared wrapper enforces read-only session settings", async () => {
  await fixture(async ({ dir, run }) => {
    const result = run(["--read-only", "--dir", dir, "--tier", "flash", "--", "analyze"])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /stub result/)
    const args = (await readFile(join(dir, "args"), "utf8")).split("\n")
    const settings = JSON.parse(args[args.indexOf("--settings") + 1])
    assert.equal(settings.allowNonWorkspaceAccess, false)
    assert.equal(settings.agentMode, "")
    assert.ok(settings.permissions.ask.includes("write_file(*)"))
    assert.ok(settings.permissions.ask.includes("command(*)"))
    assert.ok(!args.includes("--dangerously-skip-permissions"))
  })
})

for (const [mode, code, signal] of [
  ["denied", 15, "PERMISSION_DENIED"],
  ["auth", 11, "AUTH_REQUIRED"],
  ["quota", 10, "QUOTA_EXHAUSTED"],
  ["timeout", 12, "TIMEOUT"],
]) {
  test(`shared wrapper classifies ${mode} errors`, async () => {
    await fixture(async ({ run }) => {
      const result = run(["--read-only", "--tier", "flash", "--", "analyze"], { STUB_MODE: mode })
      assert.equal(result.status, code, result.stderr)
      assert.match(result.stderr, new RegExp(`AGY_SIGNAL .*${signal}`))
    })
  })
}

test("shared wrapper rejects conflicting grants and UNC paths", async () => {
  await fixture(async ({ dir, run }) => {
    const conflict = run(["--read-only", "--yolo", "--", "analyze"])
    assert.equal(conflict.status, 1)
    assert.match(conflict.stderr, /cannot combine/)
    const unc = run(["--read-only", "--dir", String.raw`\\server\share`, "--", "analyze"])
    assert.equal(unc.status, 1)
    assert.match(unc.stderr, /UNC|device/i)
    await assert.rejects(readFile(join(dir, "args"), "utf8"), { code: "ENOENT" })
  })
})

test("shared wrapper enforces the optional consumer OAuth guard", async () => {
  await fixture(async ({ dir, run }) => {
    const authDir = join(dir, ".gemini", "antigravity-cli")
    await mkdir(authDir, { recursive: true })
    await writeFile(join(authDir, "antigravity-oauth-token"), JSON.stringify({
      token: { access_token: "fixture-only" }, auth_method: "consumer",
    }))
    const result = run(["--read-only", "--tier", "flash", "--", "analyze"], {
      AGY_BLOCK_CONSUMER_OAUTH: "1",
    })
    assert.equal(result.status, 11, result.stderr)
    assert.match(result.stderr, /CONSUMER_OAUTH_BLOCKED/)
    await assert.rejects(readFile(join(dir, "args"), "utf8"), { code: "ENOENT" })
  })
})

test("doctor does not require legacy Claude adapter files", async () => {
  await fixture(async ({ dir, env }) => {
    const root = fileURLToPath(new URL("../", import.meta.url))
    await cp(join(root, "scripts"), join(dir, "scripts"), { recursive: true })
    await cp(join(root, "bin"), join(dir, "bin"), { recursive: true })
    await mkdir(join(dir, "opencode"))
    await cp(join(root, "opencode", "package.json"), join(dir, "opencode", "package.json"))
    const result = spawnSync(join(dir, "bin", "agy-doctor"), [], {
      cwd: dir,
      env: { ...env, AGY_ADC_AUTH: "true" },
      encoding: "utf8",
      timeout: 15000,
    })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /agy-delegate\.sh executable/)
    assert.match(result.stdout, /plugin version \d+\.\d+\.\d+/)
    assert.doesNotMatch(result.stdout, /hooks\/.*not executable/)
    assert.doesNotMatch(result.stdout, /\\.claude-plugin/)
  })
})
