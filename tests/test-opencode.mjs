import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import plugin, { runDelegate } from "../opencode/server.js"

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
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude")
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
  } finally {
    process.env = old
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
