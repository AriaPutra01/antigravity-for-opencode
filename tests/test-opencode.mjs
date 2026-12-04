import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, realpath, stat, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import plugin, { costArgs, delegationTimeout, handoffArgs, mediaArgs, migrateArgs, runDelegate, traceArgs } from "../opencode/server.js"
import { registerJobs } from "../opencode/jobs.js"
import { opencodeEnv } from "../opencode/env.js"

test("OpenCode registers its own tools and commands", async () => {
  const tools = []
  const commands = []
  await plugin.setup({
    permission: { hook: async () => {} },
    tool: { transform: async (fn) => fn({ namespace() {}, add(value) { tools.push(value.name) } }) },
    command: { transform: async (fn) => fn({ add(value) { commands.push(value.name) } }) },
  })
  assert.deepEqual(tools.sort(), ["cost_compare", "delegate", "doctor", "edit", "handoff", "job", "media", "migrate", "trace"])
  assert.deepEqual(commands.sort(), ["agy-delegate", "agy-doctor", "agy-edit", "agy-job", "agy-migrate"])
})

test("timeouts are validated and default to the documented value", async () => {
  assert.equal(delegationTimeout({}, "5m"), "5m")
  assert.equal(delegationTimeout({ timeout: "90s" }, "5m"), "90s")
  assert.equal(delegationTimeout({ timeout: "0" }, "5m"), "0")
  assert.throws(() => delegationTimeout({ timeout: "soon" }, "5m"), /Timeout/)
  assert.throws(() => delegationTimeout({ timeout: "5 m" }, "5m"), /Timeout/)

  let job
  await plugin.setup({
    permission: { hook: async () => {} },
    tool: { transform: async (fn) => fn({ namespace() {}, add(value) { if (value.name === "job") job = value } }) },
    command: { transform: async () => {} },
  })
  await assert.rejects(
    job.execute({ action: "start", task: "inspect", timeout: "soon" }, { signal: new AbortController().signal }),
    /Timeout/,
  )
})

test("script tools build their arguments", () => {
  assert.deepEqual(handoffArgs({ task: "x" }, "/repo"), [
    "--dir", "/repo", "--timeout", "120m", "--tier", "flash", "-",
  ])
  assert.deepEqual(handoffArgs({ task: "x", tier: "pro", verify: "npm test", allowDirty: true, background: true }, "/repo"), [
    "--dir", "/repo", "--timeout", "120m", "--tier", "pro",
    "--verify", "npm test", "--allow-dirty", "--background", "-",
  ])
  assert.deepEqual(mediaArgs({ file: "a.m4a" }), ["a.m4a", "--tier", "pro", "--timeout", "15m"])
  assert.deepEqual(mediaArgs({ file: "a.m4a", focus: "summarize", out: "t.md", convert: true, tier: "flash", timeout: "5m" }), [
    "a.m4a", "summarize", "--out", "t.md", "--convert", "--tier", "flash", "--timeout", "5m",
  ])
  assert.deepEqual(costArgs({ task: "explain" }), ["explain"])
  assert.deepEqual(costArgs({ task: "explain", tier: "pro", model: "m", effort: "high", yolo: true }), [
    "-t", "pro", "-m", "m", "-e", "high", "--yolo", "explain",
  ])
  assert.deepEqual(traceArgs({}), ["--last"])
  assert.deepEqual(traceArgs({ target: "abc" }), ["abc"])
  assert.deepEqual(traceArgs({ mode: "audit" }), ["--audit", "--last"])
  assert.deepEqual(traceArgs({ mode: "raw", target: "abc" }), ["--raw", "abc"])
  assert.deepEqual(traceArgs({ mode: "list" }), ["--list", "10"])
  assert.deepEqual(traceArgs({ mode: "list", limit: 3 }), ["--list", "3"])
  assert.deepEqual(migrateArgs({}), [])
  assert.deepEqual(migrateArgs({ apply: true, only: "commands", skip: "hooks", includeRepos: true, includeOrphanMemory: true, noRegisterProjects: true, roots: "/r", applyPermissions: true, uninstall: true, json: true }), [
    "--apply", "--only", "commands", "--skip", "hooks", "--include-repos",
    "--include-orphan-memory", "--no-register-projects", "--roots", "/r",
    "--apply-permissions", "--uninstall", "--json",
  ])
})

test("delegate registers a read-only tool and preserves arguments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-opencode-"))
  try {
    const script = join(dir, "stub")
    await writeFile(script, "#!/bin/sh\nprintf '%s\\n' \"$@\"\nprintf 'diagnostic' >&2\n", { mode: 0o755 })
    const result = await runDelegate(script, ["--read-only", "--", "a; echo unsafe"], dir, new AbortController().signal)
    assert.equal(result.code, 0)
    assert.equal(result.stdout, "--read-only\n--\na; echo unsafe\n")
    assert.equal(result.stderr, "diagnostic")
    let tool
    let command
    await plugin.setup({
      permission: { hook: async () => {} },
      tool: { transform: async (fn) => fn({ namespace() {}, add(value) { if (value.name === "delegate") tool = value } }) },
      command: { transform: async (fn) => fn({ add(value) { if (value.name === "agy-delegate") command = value } }) },
    })
    assert.equal(tool.name, "delegate")
    assert.equal(command.name, "agy-delegate")
    await assert.rejects(tool.execute({ task: "" }, {}), /task/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("delegate bounds output and handles errors and cancellation", async () => {
  const result = await runDelegate("/bin/sh", ["-c", "printf '%040000d' 0; exit 7"], ".", new AbortController().signal)
  assert.equal(result.code, 7)
  assert.equal(result.stdout.length, 32000)
  assert.equal(result.truncated, true)
  const large = await runDelegate("/bin/cat", [], ".", new AbortController().signal, "x".repeat(200_000))
  assert.equal(large.code, 0)
  assert.equal(large.stdout.length, 32000)
  assert.equal(large.truncated, true)
  await assert.rejects(runDelegate("/no/such/agy", [], ".", new AbortController().signal))
  const controller = new AbortController()
  const running = runDelegate("/bin/sh", ["-c", "sleep 30"], ".", controller.signal)
  controller.abort()
  await assert.rejects(running, /cancelled/)
})

test("permission rejection stops delegation before starting agy", async () => {
  let tool
  await plugin.setup({
    location: { directory: "/example" },
    permission: { hook: async () => {}, assert: async () => { throw new Error("permission denied") } },
    tool: { transform: async (fn) => fn({ namespace() {}, add(value) { if (value.name === "delegate") tool = value } }) },
    command: { transform: async () => {} },
  })
  await assert.rejects(tool.execute({ task: "inspect" }, {
    sessionID: "session", agent: "build", messageID: "message", id: "call",
    signal: new AbortController().signal,
  }), /permission denied/)
})

test("real wrapper delegates read-only to a stub agy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-opencode-wrapper-"))
  const old = { ...process.env }
  try {
    await writeFile(join(dir, "agy"), `#!/bin/sh
case "$1" in
  --help) printf '%s\\n' '--settings' '--print-timeout';;
  models) echo 'gemini-4-hydrogen-high';;
  *) pwd > "$AGY_TEST_CWD"; printf '%s\\n' "$@" > "$AGY_TEST_ARGS"; echo 'stub digest';;
esac
`, { mode: 0o755 })
    process.env.PATH = `${dir}:${old.PATH}`
    process.env.HOME = dir
    await mkdir(join(dir, ".claude"))
    await writeFile(join(dir, ".claude", "settings.json"), JSON.stringify({
      pluginConfigs: { antigravity: { options: { tier_flash: "Poison Config" } } },
    }))
    process.env.CLAUDE_CONFIG_DIR = join(dir, ".claude")
    process.env.CLAUDE_PLUGIN_OPTION_TIER_FLASH = "Poison Environment"
    process.env.CLAUDE_PLUGIN_OPTION_STRUCTURED_OUTPUT = "off"
    process.env.AGY_TEST_ARGS = join(dir, "args")
    process.env.AGY_TEST_CWD = join(dir, "cwd")
    let tool
    let permission
    await plugin.setup({
      location: { directory: dir },
      permission: { hook: async () => {}, assert: async (request) => { permission = request } },
      tool: { transform: async (fn) => fn({ namespace() {}, add(value) { if (value.name === "delegate") tool = value } }) },
      command: { transform: async () => {} },
    })
    const result = await tool.execute({ task: "Analyze the repo" }, {
      sessionID: "session", agent: "build", messageID: "message", id: "call",
      signal: new AbortController().signal,
    })
    assert.match(result.content, /Antigravity completed/)
    assert.match(result.content, /stub digest/)
    assert.equal(permission.action, "agy_delegate")
    assert.deepEqual(permission.resources, [dir])
    assert.deepEqual(permission.save, [dir])
    const args = await readFile(process.env.AGY_TEST_ARGS, "utf8")
    assert.equal((await readFile(process.env.AGY_TEST_CWD, "utf8")).trim(), await realpath(dir))
    assert.match(args, /--settings/)
    assert.match(args, /"allowNonWorkspaceAccess":false/)
    assert.match(args, /Analyze the repo/)
    assert.match(args, /Do not use command, run_command, shell, or terminal tools/)
    assert.doesNotMatch(args, /Poison Config|Poison Environment/)
  } finally {
    process.env = old
    await rm(dir, { recursive: true, force: true })
  }
})

test("OpenCode subprocesses ignore Claude options but preserve agy configuration", () => {
  const old = { ...process.env }
  try {
    process.env.CLAUDE_CONFIG_DIR = "/some/claude"
    process.env.CLAUDE_PLUGIN_OPTION_TIER_FLASH = "unrelated"
    process.env.AGY_BLOCK_CONSUMER_OAUTH = "1"
    const env = opencodeEnv()
    assert.equal(env.CLAUDE_CONFIG_DIR, undefined)
    assert.equal(env.CLAUDE_PLUGIN_OPTION_TIER_FLASH, undefined)
    assert.equal(env.AGY_IGNORE_CLAUDE_CONFIG, "1")
    assert.equal(env.AGY_BLOCK_CONSUMER_OAUTH, "1")
    assert.equal(process.env.CLAUDE_PLUGIN_OPTION_TIER_FLASH, "unrelated")
  } finally {
    process.env = old
  }
})

test("shared wrapper can opt out of Claude configuration without changing legacy behavior", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-opencode-config-"))
  try {
    await mkdir(join(dir, ".claude"))
    await writeFile(join(dir, ".claude", "settings.json"), JSON.stringify({
      pluginConfigs: { antigravity: { options: { tier_flash: "Poison Config" } } },
    }))
    const env = { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: join(dir, ".claude") }
    delete env.AGY_IGNORE_CLAUDE_CONFIG
    for (const key of Object.keys(env)) {
      if (key.startsWith("CLAUDE_PLUGIN_OPTION_")) delete env[key]
    }
    const wrapper = new URL("../bin/agy-delegate", import.meta.url).pathname
    const args = ["--print-command", "--tier", "flash", "task"]
    const legacy = await runDelegate(wrapper, args, dir, new AbortController().signal, undefined, env)
    assert.match(legacy.stdout, /Poison\\ Config/)
    const isolated = await runDelegate(wrapper, args, dir, new AbortController().signal, undefined, {
      ...env, AGY_IGNORE_CLAUDE_CONFIG: "1",
    })
    assert.doesNotMatch(isolated.stdout, /Poison/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("missing agy and authentication failures remain visible", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-opencode-errors-"))
  const old = { ...process.env }
  try {
    process.env.PATH = "/usr/bin:/bin"
    process.env.HOME = dir
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude")
    process.env.CLAUDE_PLUGIN_OPTION_STRUCTURED_OUTPUT = "off"
    const wrapper = new URL("../bin/agy-delegate", import.meta.url).pathname
    const args = ["--read-only", "--dir", dir, "--tier", "flash", "--", "Check"]
    const missing = await runDelegate(wrapper, args, dir, new AbortController().signal)
    assert.equal(missing.code, 13)
    assert.match(missing.stderr, /agy.*not found|agy.*not installed/i)

    await writeFile(join(dir, "agy"), `#!/bin/sh
case "$1" in
  --help) echo '--settings';;
  models) echo 'gemini-4-hydrogen-high';;
  *) echo 'authentication required' >&2; exit 1;;
esac
`, { mode: 0o755 })
    process.env.PATH = `${dir}:/usr/bin:/bin`
    const auth = await runDelegate(wrapper, args, dir, new AbortController().signal)
    assert.equal(auth.code, 11)
    assert.match(auth.stderr, /AUTH_REQUIRED/)
  } finally {
    process.env = old
    await rm(dir, { recursive: true, force: true })
  }
})

test("edit asks for approval and passes restricted settings to agy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-opencode-edit-"))
  const old = { ...process.env }
  try {
    await writeFile(join(dir, "agy"), `#!/bin/sh
case "$1" in
  --help) printf '%s\\n' '--settings' '--print-timeout';;
  models) echo 'gemini-4-hydrogen-high';;
  *) printf '%s\\n' "$@" > "$AGY_TEST_ARGS"; echo 'edited';;
esac
`, { mode: 0o755 })
    process.env.PATH = `${dir}:${old.PATH}`
    process.env.HOME = dir
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude")
    process.env.CLAUDE_PLUGIN_OPTION_STRUCTURED_OUTPUT = "off"
    process.env.AGY_TEST_ARGS = join(dir, "args")
    let tool
    let hook
    let permission
    let command
    await plugin.setup({
      location: { directory: dir },
      permission: {
        hook: async (name, fn) => { assert.equal(name, "evaluate"); hook = fn },
        assert: async (request) => { permission = request },
      },
      tool: { transform: async (fn) => fn({ namespace() {}, add(value) { if (value.name === "edit") tool = value } }) },
      command: { transform: async (fn) => fn({ add(value) { if (value.name === "agy-edit") command = value } }) },
    })
    assert.equal(command.name, "agy-edit")
    const event = { action: "agy_edit", effect: "allow" }
    hook(event)
    assert.equal(event.effect, "ask")
    const other = { action: "read", effect: "allow" }
    hook(other)
    assert.equal(other.effect, "allow")
    const cancel = { action: "agy_job_cancel", effect: "allow" }
    hook(cancel)
    assert.equal(cancel.effect, "ask")
    const result = await tool.execute({ task: "Edit the fixture" }, {
      sessionID: "session", agent: "build", messageID: "message", id: "call",
      signal: new AbortController().signal,
    })
    assert.equal(permission.action, "agy_edit")
    assert.deepEqual(permission.resources, [dir])
    assert.deepEqual(permission.save, [])
    assert.match(result.content, /Antigravity completed/)
    assert.match(result.content, /Inspect the workspace and diff even on failure/)
    const args = await readFile(process.env.AGY_TEST_ARGS, "utf8")
    assert.match(args, /--mode\naccept-edits/)
    assert.match(args, /"allowNonWorkspaceAccess":false/)
    assert.match(args, /"deny":\["command\(\*\)"\]/)
    assert.match(args, /Do not run commands/)
    assert.doesNotMatch(args, /--dangerously-skip-permissions/)
  } finally {
    process.env = old
    await rm(dir, { recursive: true, force: true })
  }
})

test("background jobs stay scoped, private, cancellable, and report results", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-opencode-jobs-"))
  const old = { ...process.env }
  let tool
  let runningId
  try {
    const workspace = join(dir, "workspace")
    const other = join(dir, "other")
    await mkdir(workspace)
    await mkdir(other)
    await writeFile(join(dir, "agy"), `#!/bin/sh
case "$1" in
  --help) printf '%s\\n' '--settings' '--print-timeout';;
  models) echo 'gemini-4-hydrogen-high';;
  *) printf '%s\\n' "$@" > "$AGY_TEST_ARGS"
     if [ "\${AGY_TEST_WAIT:-}" = "1" ]; then
       echo partial > partial.txt
       sleep 30 & echo "$!" > "$AGY_TEST_MARKER"
       wait
     fi; echo 'background digest';;
esac
`, { mode: 0o755 })
    process.env.PATH = `${dir}:${old.PATH}`
    process.env.HOME = dir
    process.env.XDG_STATE_HOME = join(dir, "state")
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude")
    process.env.CLAUDE_PLUGIN_OPTION_STRUCTURED_OUTPUT = "off"
    process.env.AGY_BLOCK_CONSUMER_OAUTH = "0"
    process.env.AGY_TEST_MARKER = join(dir, "marker")
    process.env.AGY_TEST_ARGS = join(dir, "args")
    let permission
    const ctx = {
      location: { directory: workspace },
      permission: { hook: async () => {}, assert: async (request) => { permission = request } },
      tool: { transform: async (fn) => fn({ namespace() {}, add(value) { if (value.name === "job") tool = value } }) },
      command: { transform: async () => {} },
    }
    await plugin.setup(ctx)
    const context = { sessionID: "session", agent: "build", messageID: "message", id: "call", signal: new AbortController().signal }
    await assert.rejects(tool.execute({ action: "result", id: "../other" }, context), /valid job ID/)
    await assert.rejects(tool.execute({ action: "start", task: "x".repeat(32001) }, context), /32000 bytes/)
    const started = await tool.execute({ action: "start", task: "Analyze the fixture" }, context)
    assert.equal(permission.action, "agy_job")
    const id = started.content.match(/\d{8}-\d{6}-\d+-\d+/)?.[0]
    assert.ok(id, started.content)
    let result
    for (let i = 0; i < 100; i++) {
      const status = await tool.execute({ action: "status", id }, context)
      if (/state=(done|failed|cancelled)/.test(status.content)) {
        result = await tool.execute({ action: "result", id }, context)
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.match(result?.content || "", /background digest/)
    assert.match(result.content, /\[exit rc=0/)
    const crypto = await import("node:crypto")
    const hash = crypto.createHash("sha256").update(await realpath(workspace)).digest("hex")
    const registry = join(process.env.XDG_STATE_HOME, "antigravity-opencode", "jobs", hash)
    assert.equal((await stat(registry)).mode & 0o077, 0)
    assert.equal((await stat(join(registry, id, "out"))).mode & 0o077, 0)
    ctx.location.directory = other
    const isolated = await tool.execute({ action: "status", id }, context)
    assert.match(isolated.content, /failed \(exit 1\)/)
    ctx.location.directory = workspace
    process.env.AGY_TEST_WAIT = "1"
    const running = await tool.execute({ action: "start", task: "Edit the fixture", mode: "edit" }, context)
    assert.equal(permission.action, "agy_edit")
    runningId = running.content.match(/\d{8}-\d{6}-\d+-\d+/)?.[0]
    assert.ok(runningId, running.content)
    let marker = ""
    for (let i = 0; i < 100 && !marker; i++) {
      marker = await readFile(process.env.AGY_TEST_MARKER, "utf8").catch(() => "")
      if (!marker) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.match(marker, /^\d+/)
    const editArgs = await readFile(process.env.AGY_TEST_ARGS, "utf8")
    assert.match(editArgs, /--mode\naccept-edits/)
    assert.match(editArgs, /"deny":\["command\(\*\)"\]/)
    assert.doesNotMatch(editArgs, /--dangerously-skip-permissions/)
    const pending = await tool.execute({ action: "result", id: runningId }, context)
    assert.match(pending.content, /is still running/)
    assert.doesNotMatch(pending.content, /failed \(exit 2\)/)
    const cancelled = await tool.execute({ action: "cancel", id: runningId }, context)
    assert.equal(permission.action, "agy_job_cancel")
    assert.match(cancelled.content, /cancelled/)
    assert.match(cancelled.content, /inspect the workspace and diff/i)
    const status = await tool.execute({ action: "status", id: runningId }, context)
    assert.match(status.content, /state=cancelled/)
    assert.equal((await readFile(join(workspace, "partial.txt"), "utf8")).trim(), "partial")
    const ps = spawnSync("ps", ["-p", marker.trim(), "-o", "stat="], { encoding: "utf8" })
    assert.ok(ps.status !== 0 || !ps.stdout.trim() || /^Z/i.test(ps.stdout.trim()), `child still alive: ${ps.stdout}`)
  } finally {
    if (runningId) {
      await tool.execute({ action: "cancel", id: runningId }, {
        sessionID: "session", agent: "build", messageID: "message", id: "call", signal: new AbortController().signal,
      }).catch(() => {})
    }
    process.env = old
    await rm(dir, { recursive: true, force: true })
  }
})

test("background edit and cancellation cannot bypass rejected approval", async () => {
  let tool
  await plugin.setup({
    location: { directory: process.cwd() },
    permission: { hook: async () => {}, assert: async () => { throw new Error("permission denied") } },
    tool: { transform: async (fn) => fn({ namespace() {}, add(value) { if (value.name === "job") tool = value } }) },
    command: { transform: async () => {} },
  })
  const context = { sessionID: "session", agent: "build", messageID: "message", id: "call", signal: new AbortController().signal }
  await assert.rejects(tool.execute({ action: "start", mode: "edit", task: "edit" }, context), /permission denied/)
  await assert.rejects(tool.execute({ action: "cancel", id: "20261203-120000-123-456" }, context), /permission denied/)
})

test("interrupted job start leaves a warning in the session inbox", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-opencode-job-interrupt-"))
  const old = { ...process.env }
  try {
    process.env.XDG_STATE_HOME = join(dir, "state")
    process.env.AGY_DELEGATE = "/untrusted/override"
    let tool
    let warning
    let notifyStarted
    const started = new Promise((resolve) => { notifyStarted = resolve })
    await registerJobs({
      location: { directory: dir },
      permission: { assert: async () => {} },
      session: { synthetic: async (message) => { warning = message } },
      tool: { transform: async (fn) => fn({ add(value) { tool = value } }) },
    }, async (_bin, _args, _cwd, signal, _input, env) => {
      assert.equal(env.AGY_DELEGATE, undefined)
      notifyStarted()
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }))
    })
    const controller = new AbortController()
    const running = tool.execute({ action: "start", task: "Inspect files" }, {
      sessionID: "session", agent: "build", messageID: "message", id: "call", signal: controller.signal,
    })
    await started
    controller.abort()
    await assert.rejects(running, /cancelled/)
    assert.equal(warning.resume, false)
    assert.match(warning.text, /list jobs before retrying/i)
    assert.match(warning.text, /inspect the workspace and diff/i)
  } finally {
    process.env = old
    await rm(dir, { recursive: true, force: true })
  }
})

test("edit permission rejection prevents delegation", async () => {
  let tool
  await plugin.setup({
    location: { directory: "/example" },
    permission: { hook: async () => {}, assert: async () => { throw new Error("permission denied") } },
    tool: { transform: async (fn) => fn({ namespace() {}, add(value) { if (value.name === "edit") tool = value } }) },
    command: { transform: async () => {} },
  })
  await assert.rejects(tool.execute({ task: "edit" }, {
    sessionID: "session", agent: "build", messageID: "message", id: "call",
    signal: new AbortController().signal,
  }), /permission denied/)
})

test("failed edit reports that partial changes need review", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-opencode-partial-"))
  const old = { ...process.env }
  try {
    await writeFile(join(dir, "agy"), `#!/bin/sh
case "$1" in
  --help) printf '%s\\n' '--settings' '--print-timeout';;
  models) echo 'gemini-4-hydrogen-high';;
  *) echo 'partial change' > partial.txt; echo 'authentication required' >&2; exit 1;;
esac
`, { mode: 0o755 })
    process.env.PATH = `${dir}:${old.PATH}`
    process.env.HOME = dir
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude")
    process.env.CLAUDE_PLUGIN_OPTION_STRUCTURED_OUTPUT = "off"
    let tool
    await plugin.setup({
      location: { directory: dir },
      permission: { hook: async () => {}, assert: async () => {} },
      tool: { transform: async (fn) => fn({ namespace() {}, add(value) { if (value.name === "edit") tool = value } }) },
      command: { transform: async () => {} },
    })
    const result = await tool.execute({ task: "edit" }, {
      sessionID: "session", agent: "build", messageID: "message", id: "call",
      signal: new AbortController().signal,
    })
    assert.match(result.content, /failed \(exit 11\)/)
    assert.match(result.content, /changes may already exist/)
    assert.equal((await readFile(join(dir, "partial.txt"), "utf8")).trim(), "partial change")
  } finally {
    process.env = old
    await rm(dir, { recursive: true, force: true })
  }
})

test("cancelled edit records a warning without resuming the agent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-opencode-cancel-"))
  const old = { ...process.env }
  try {
    await writeFile(join(dir, "agy"), `#!/bin/sh
case "$1" in
  --help) printf '%s\\n' '--settings' '--print-timeout';;
  models) echo 'gemini-4-hydrogen-high';;
  *) echo 'partial change' > partial.txt; sleep 30;;
esac
`, { mode: 0o755 })
    process.env.PATH = `${dir}:${old.PATH}`
    process.env.HOME = dir
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude")
    process.env.CLAUDE_PLUGIN_OPTION_STRUCTURED_OUTPUT = "off"
    let tool
    let warning
    await plugin.setup({
      location: { directory: dir },
      permission: { hook: async () => {}, assert: async () => {} },
      session: { synthetic: async (message) => { warning = message } },
      tool: { transform: async (fn) => fn({ namespace() {}, add(value) { if (value.name === "edit") tool = value } }) },
      command: { transform: async () => {} },
    })
    const controller = new AbortController()
    const running = tool.execute({ task: "edit" }, {
      sessionID: "session", agent: "build", messageID: "message", id: "call", signal: controller.signal,
    })
    let partial
    for (let i = 0; i < 100; i++) {
      partial = await readFile(join(dir, "partial.txt"), "utf8").catch(() => "")
      if (partial) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(partial.trim(), "partial change")
    controller.abort()
    await assert.rejects(running, /cancelled/)
    assert.equal(warning.sessionID, "session")
    assert.equal(warning.resume, false)
    assert.match(warning.text, /may have changed.*inspect the workspace and diff/i)
    assert.equal((await readFile(join(dir, "partial.txt"), "utf8")).trim(), "partial change")
  } finally {
    process.env = old
    await rm(dir, { recursive: true, force: true })
  }
})
