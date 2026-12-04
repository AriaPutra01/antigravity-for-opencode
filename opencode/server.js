import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { registerJobs, jobRegistry } from "./jobs.js"
import { opencodeEnv } from "./env.js"

const wrapper = fileURLToPath(new URL("../bin/agy-delegate", import.meta.url))
const doctor = fileURLToPath(new URL("../bin/agy-doctor", import.meta.url))
const traceScript = fileURLToPath(new URL("../bin/agy-trace", import.meta.url))
const costScript = fileURLToPath(new URL("../bin/agy-cost-compare", import.meta.url))
const mediaScript = fileURLToPath(new URL("../bin/agy-media", import.meta.url))
const handoffScript = fileURLToPath(new URL("../bin/agy-handoff", import.meta.url))
const migrateScript = fileURLToPath(new URL("../bin/agy-migrate", import.meta.url))
const outputLimit = 32_000
const timeoutPattern = /^[0-9]+[smh]?$/

export function delegationTimeout(input, fallback) {
  const timeout = input.timeout || fallback
  if (!timeoutPattern.test(timeout)) throw new Error("Timeout must be a duration such as 90s, 5m, or 0")
  return timeout
}

function describe(label, result) {
  const status = result.code === 0 ? "completed" : `failed (exit ${result.code ?? result.killedBy})`
  return `${label} ${status}.\n${result.stdout}${result.stderr ? `Diagnostics:\n${result.stderr}` : ""}${result.truncated ? "\nOutput truncated." : ""}`
}

export function handoffArgs(input, directory) {
  const args = [
    "--dir", directory,
    "--timeout", delegationTimeout(input, "120m"),
    "--tier", input.tier || "flash",
  ]
  if (input.verify) args.push("--verify", input.verify)
  if (input.allowDirty) args.push("--allow-dirty")
  if (input.background) args.push("--background")
  args.push("-")
  return args
}

export function mediaArgs(input) {
  const args = [input.file]
  if (input.focus) args.push(input.focus)
  if (input.out) args.push("--out", input.out)
  if (input.convert) args.push("--convert")
  args.push("--tier", input.tier || "pro", "--timeout", delegationTimeout(input, "15m"))
  return args
}

export function costArgs(input) {
  const args = []
  if (input.tier) args.push("-t", input.tier)
  if (input.model) args.push("-m", input.model)
  if (input.effort) args.push("-e", input.effort)
  if (input.yolo) args.push("--yolo")
  args.push(input.task)
  return args
}

export function traceArgs(input) {
  const mode = input.mode || "steps"
  if (mode === "list") return ["--list", String(input.limit || 10)]
  if (mode === "audit") return ["--audit", input.target || "--last"]
  if (mode === "raw") return ["--raw", input.target || "--last"]
  return [input.target || "--last"]
}

export function migrateArgs(input) {
  const args = []
  if (input.apply) args.push("--apply")
  if (input.only) args.push("--only", input.only)
  if (input.skip) args.push("--skip", input.skip)
  if (input.includeRepos) args.push("--include-repos")
  if (input.includeOrphanMemory) args.push("--include-orphan-memory")
  if (input.noRegisterProjects) args.push("--no-register-projects")
  if (input.roots) args.push("--roots", input.roots)
  if (input.applyPermissions) args.push("--apply-permissions")
  if (input.uninstall) args.push("--uninstall")
  if (input.json) args.push("--json")
  return args
}

export function runDelegate(executable, args, cwd, signal, input, env = process.env) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Delegation cancelled"))
    const child = spawn(executable, args, {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    })
    if (child.stdin) {
      child.stdin.on("error", (error) => {
        if (error.code !== "EPIPE") reject(error)
      })
      child.stdin.end(input)
    }
    let stdout = ""
    let stderr = ""
    let truncated = false
    const collect = (current, chunk) => {
      const text = current + chunk.toString()
      if (text.length > outputLimit) truncated = true
      return text.slice(0, outputLimit)
    }
    child.stdout.on("data", (chunk) => { stdout = collect(stdout, chunk) })
    child.stderr.on("data", (chunk) => { stderr = collect(stderr, chunk) })
    const kill = (sig) => {
      if (!child.pid) return
      try {
        if (process.platform === "win32") child.kill(sig)
        else process.kill(-child.pid, sig)
      } catch (error) {
        if (error.code !== "ESRCH") throw error
      }
    }
    let forceKill
    const abort = () => {
      kill("SIGTERM")
      forceKill = setTimeout(() => kill("SIGKILL"), 2000)
      forceKill.unref()
    }
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
    child.on("error", (error) => {
      signal.removeEventListener("abort", abort)
      clearTimeout(forceKill)
      reject(error)
    })
    child.on("close", (code, killedBy) => {
      signal.removeEventListener("abort", abort)
      clearTimeout(forceKill)
      if (signal.aborted) return reject(new Error("Delegation cancelled; inspect the workspace if needed."))
      resolve({ code, killedBy, stdout, stderr, truncated })
    })
  })
}

export default {
  id: "antigravity",
  async setup(ctx) {
    await ctx.permission.hook("evaluate", (event) => {
      if (["agy_edit", "agy_handoff", "agy_media", "agy_migrate", "agy_cost_compare", "agy_job_cancel"].includes(event.action)) {
        event.effect = "ask"
      }
    })
    await ctx.tool.transform((editor) => {
      editor.namespace({ name: "agy", description: "Antigravity CLI delegation" })
      editor.add({
        name: "delegate",
        description: "Delegate a read-only repository analysis to the Antigravity CLI. Returns a compact, untrusted digest; verify important findings independently.",
        input: {
          type: "object",
          properties: {
            task: { type: "string", minLength: 1, description: "Specific analysis task" },
            tier: { type: "string", enum: ["flash", "flash-lo", "pro"] },
            timeout: { type: "string", description: "Wall-clock limit such as 90s, 5m, or 0 (default 5m)" },
          },
          required: ["task"],
          additionalProperties: false,
        },
        options: { namespace: "agy", codemode: false },
        execute: async (input, context) => {
          if (!input.task?.trim() || (input.tier && !["flash", "flash-lo", "pro"].includes(input.tier))) {
            throw new Error("A task and a valid tier are required")
          }
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "agy_delegate",
            resources: [ctx.location.directory],
            save: [ctx.location.directory],
            metadata: { task: input.task, mode: "read-only" },
          })
          const result = await runDelegate(wrapper, [
            "--read-only", "--digest", "--dir", ctx.location.directory,
            "--timeout", delegationTimeout(input, "5m"), "--tier", input.tier || "flash", "-",
          ], ctx.location.directory, context.signal,
          `${input.task}\n\nRead-only constraints: Do not use command, run_command, shell, or terminal tools. Use available file-reading and search tools instead. Do not modify files. If the task cannot be completed without a command, report the limitation and stop.`, opencodeEnv())
          const status = result.code === 0 ? "completed" : `failed (exit ${result.code ?? result.killedBy})`
          return {
            content: `Antigravity ${status}.\n${result.stdout}\n${result.stderr ? `Diagnostics:\n${result.stderr}` : ""}${result.truncated ? "\nOutput truncated." : ""}`,
          }
        },
      })
      editor.add({
        name: "edit",
        description: "Delegate workspace file edits to Antigravity after user approval. Shell commands are denied; the caller must inspect the diff and run tests.",
        input: {
          type: "object",
          properties: {
            task: { type: "string", minLength: 1, description: "Specific file-editing task" },
            tier: { type: "string", enum: ["flash", "flash-lo", "pro"] },
            timeout: { type: "string", description: "Wall-clock limit such as 90s, 5m, or 0 (default 5m)" },
          },
          required: ["task"],
          additionalProperties: false,
        },
        options: { namespace: "agy", codemode: false },
        execute: async (input, context) => {
          if (!input.task?.trim() || (input.tier && !["flash", "flash-lo", "pro"].includes(input.tier))) {
            throw new Error("A task and a valid tier are required")
          }
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "agy_edit",
            resources: [ctx.location.directory],
            save: [],
            metadata: {
              task: input.task,
              mode: "workspace edits",
              warning: "Edits may remain after cancellation or failure; inspect the workspace and diff.",
            },
          })
          if (context.signal.aborted) throw new Error("Delegation cancelled before starting")
          const warnCancelled = () => {
            void ctx.session.synthetic({
              sessionID: context.sessionID,
              text: `Antigravity edit was cancelled. Files in ${ctx.location.directory} may have changed; inspect the workspace and diff before continuing. The process may still be stopping.`,
              resume: false,
            }).catch((error) => console.error("Could not record Antigravity cancellation warning:", error))
          }
          context.signal.addEventListener("abort", warnCancelled, { once: true })
          let result
          try {
            result = await runDelegate(wrapper, [
              "--mode", "accept-edits", "--settings",
              '{"allowNonWorkspaceAccess":false,"permissions":{"deny":["command(*)"]}}',
              "--digest", "--dir", ctx.location.directory, "--timeout", delegationTimeout(input, "5m"),
              "--tier", input.tier || "flash", "-",
            ], ctx.location.directory, context.signal,
            `${input.task}\n\nEdit workspace files only. Do not run commands, shell, tests, linters, or git. Report files changed and any limitations. The caller will inspect the diff and run tests.`, opencodeEnv())
          } finally {
            context.signal.removeEventListener("abort", warnCancelled)
          }
          const status = result.code === 0 ? "completed" : `failed (exit ${result.code ?? result.killedBy})`
          return {
            content: `Antigravity ${status}. Inspect the workspace and diff even on failure or cancellation; changes may already exist.\n${result.stdout}\n${result.stderr ? `Diagnostics:\n${result.stderr}` : ""}${result.truncated ? "\nOutput truncated." : ""}`,
          }
        },
      })
      editor.add({
        name: "doctor",
        description: "Run the Antigravity health check (agy-doctor) and report its output.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "agy", codemode: false },
        execute: async (_input, context) => {
          const result = await runDelegate(doctor, [], ctx.location.directory, context.signal, undefined, opencodeEnv())
          const status = result.code === 0 ? "passed" : `reported problems (exit ${result.code ?? result.killedBy})`
          return {
            content: `Antigravity doctor ${status}.\n${result.stdout}${result.stderr ? `Diagnostics:\n${result.stderr}` : ""}${result.truncated ? "\nOutput truncated." : ""}`,
          }
        },
      })
      editor.add({
        name: "handoff",
        description: "Hand a whole implementation task to Antigravity: it edits files, runs the repository verification command, and allows one fix-up. Requires approval; inspect the diff and tests afterward.",
        input: {
          type: "object",
          properties: {
            task: { type: "string", minLength: 1, description: "Requirement to implement" },
            tier: { type: "string", enum: ["flash", "flash-lo", "pro"] },
            timeout: { type: "string", description: "Wall-clock limit such as 30m or 120m (default 120m)" },
            verify: { type: "string", description: "Verification command; detected from the repository when omitted" },
            allowDirty: { type: "boolean", description: "Allow a dirty git worktree" },
            background: { type: "boolean", description: "Detach as a background job and return its ID immediately" },
          },
          required: ["task"],
          additionalProperties: false,
        },
        options: { namespace: "agy", codemode: false },
        execute: async (input, context) => {
          if (!input.task?.trim() || (input.tier && !["flash", "flash-lo", "pro"].includes(input.tier))) {
            throw new Error("A task and a valid tier are required")
          }
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "agy_handoff",
            resources: [ctx.location.directory],
            save: input.background ? [] : [ctx.location.directory],
            metadata: {
              task: input.task,
              mode: input.background ? "background handoff" : "workspace edits and verification",
              warning: "Edits and commands may remain after cancellation or failure; inspect the workspace, diff, and test output.",
            },
          })
          const args = handoffArgs(input, ctx.location.directory)
          const env = opencodeEnv()
          if (input.background) env.ANTIGRAVITY_JOBS = await jobRegistry(ctx.location.directory)
          const result = await runDelegate(handoffScript, args, ctx.location.directory, context.signal, input.task, env)
          return { content: describe("Antigravity handoff", result) }
        },
      })
      editor.add({
        name: "media",
        description: "Send an audio, video, or image file to Antigravity and return a timestamped digest. Requires approval; the file leaves the workspace.",
        input: {
          type: "object",
          properties: {
            file: { type: "string", minLength: 1, description: "Media file path, absolute or relative to the workspace" },
            focus: { type: "string", description: "Optional focus or question" },
            out: { type: "string", description: "Where to write the full transcript" },
            convert: { type: "boolean", description: "Convert unsupported audio formats before sending" },
            tier: { type: "string", enum: ["flash", "flash-lo", "pro"] },
            timeout: { type: "string", description: "Wall-clock limit such as 5m (default 15m)" },
          },
          required: ["file"],
          additionalProperties: false,
        },
        options: { namespace: "agy", codemode: false },
        execute: async (input, context) => {
          if (!input.file?.trim() || (input.tier && !["flash", "flash-lo", "pro"].includes(input.tier))) {
            throw new Error("A file and a valid tier are required")
          }
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "agy_media",
            resources: [input.file],
            save: input.out ? [input.out] : [],
            metadata: { file: input.file, mode: "media digest" },
          })
          const args = mediaArgs(input)
          const result = await runDelegate(mediaScript, args, ctx.location.directory, context.signal, undefined, opencodeEnv())
          return { content: describe("Antigravity media", result) }
        },
      })
      editor.add({
        name: "cost_compare",
        description: "Run a task through Antigravity and report token and cost estimates compared with the conductor. Requires approval; the task leaves the workspace.",
        input: {
          type: "object",
          properties: {
            task: { type: "string", minLength: 1, description: "Task to run and measure" },
            tier: { type: "string", enum: ["flash", "flash-lo", "pro"] },
            model: { type: "string", description: "Exact model name instead of a tier" },
            effort: { type: "string", description: "Reasoning effort override" },
            yolo: { type: "boolean", description: "Allow tool use during the measured run" },
          },
          required: ["task"],
          additionalProperties: false,
        },
        options: { namespace: "agy", codemode: false },
        execute: async (input, context) => {
          if (!input.task?.trim() || (input.tier && !["flash", "flash-lo", "pro"].includes(input.tier))) {
            throw new Error("A task and a valid tier are required")
          }
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "agy_cost_compare",
            resources: [ctx.location.directory],
            save: [],
            metadata: { task: input.task, mode: "cost comparison" },
          })
          const args = costArgs(input)
          const result = await runDelegate(costScript, args, ctx.location.directory, context.signal, undefined, opencodeEnv())
          return { content: describe("Antigravity cost comparison", result) }
        },
      })
      editor.add({
        name: "trace",
        description: "Read a recorded Antigravity transcript: step list, audit, raw JSONL, or recent runs.",
        input: {
          type: "object",
          properties: {
            target: { type: "string", description: "Conversation ID or transcript path; defaults to the most recent run" },
            mode: { type: "string", enum: ["steps", "audit", "raw", "list"] },
            limit: { type: "integer", minimum: 1, description: "Number of recent runs to list (default 10)" },
          },
          additionalProperties: false,
        },
        options: { namespace: "agy", codemode: false },
        execute: async (input, context) => {
          const args = traceArgs(input)
          const result = await runDelegate(traceScript, args, ctx.location.directory, context.signal, undefined, opencodeEnv())
          return { content: describe("Antigravity trace", result) }
        },
      })
      editor.add({
        name: "migrate",
        description: "Plan or apply migration of a Claude Code setup to Antigravity. Dry-run unless apply is true; apply requires approval.",
        input: {
          type: "object",
          properties: {
            apply: { type: "boolean", description: "Write changes (default is a dry-run plan)" },
            only: { type: "string", description: "Comma-separated units to include" },
            skip: { type: "string", description: "Comma-separated units to exclude" },
            includeRepos: { type: "boolean" },
            includeOrphanMemory: { type: "boolean" },
            noRegisterProjects: { type: "boolean" },
            roots: { type: "string" },
            applyPermissions: { type: "boolean" },
            uninstall: { type: "boolean" },
            json: { type: "boolean" },
          },
          additionalProperties: false,
        },
        options: { namespace: "agy", codemode: false },
        execute: async (input, context) => {
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "agy_migrate",
            resources: [process.env.HOME || ctx.location.directory],
            save: input.apply ? [process.env.HOME || ctx.location.directory] : [],
            metadata: { mode: input.apply ? "apply migration" : "migration plan", uninstall: Boolean(input.uninstall) },
          })
          const args = migrateArgs(input)
          const result = await runDelegate(migrateScript, args, ctx.location.directory, context.signal, undefined, opencodeEnv())
          return { content: describe("Antigravity migrate", result) }
        },
      })
    })
    await registerJobs(ctx, runDelegate)
    await ctx.command.transform((editor) => {
      editor.add({
        name: "agy-delegate",
        description: "Delegate a read-only analysis to Antigravity",
        execute: async ({ sessionID, prompt, delivery }) => {
          await ctx.session.prompt({
            ...prompt, sessionID, delivery,
            text: `Use the agy_delegate tool for this read-only analysis. Verify important findings independently and report failures honestly.\n\n${prompt.text}`,
          })
        },
      })
      editor.add({
        name: "agy-job",
        description: "Start or manage an Antigravity background job",
        execute: async ({ sessionID, prompt, delivery }) => {
          await ctx.session.prompt({
            ...prompt, sessionID, delivery,
            text: `Use the agy_job tool to start, list, check, collect, or cancel this background job. Never wait or poll; report its ID and status. For edit jobs, inspect the workspace and diff after completion, failure, or cancellation, and run relevant tests.\n\n${prompt.text}`,
          })
        },
      })
      editor.add({
        name: "agy-doctor",
        description: "Check the Antigravity CLI and plugin setup",
        execute: async ({ sessionID, prompt, delivery }) => {
          await ctx.session.prompt({
            ...prompt, sessionID, delivery,
            text: `Use the agy_doctor tool and report its checks and any suggested fix. Do not attempt the fixes yourself.\n\n${prompt.text}`,
          })
        },
      })
      editor.add({
        name: "agy-edit",
        description: "Delegate approved workspace file edits to Antigravity",
        execute: async ({ sessionID, prompt, delivery }) => {
          await ctx.session.prompt({
            ...prompt, sessionID, delivery,
            text: `Use the agy_edit tool for this file-editing task. After it finishes, inspect the workspace and diff even if it fails or is cancelled; run relevant tests yourself. Report verification and limitations.\n\n${prompt.text}`,
          })
        },
      })
      editor.add({
        name: "agy-migrate",
        description: "Plan or apply a Claude Code to Antigravity migration",
        execute: async ({ sessionID, prompt, delivery }) => {
          await ctx.session.prompt({
            ...prompt, sessionID, delivery,
            text: `Use the agy_migrate tool. Run it without apply first and report the plan; only run with apply after the user explicitly confirms.\n\n${prompt.text}`,
          })
        },
      })
    })
  },
}
