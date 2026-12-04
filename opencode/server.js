import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { registerJobs } from "./jobs.js"
import { opencodeEnv } from "./env.js"

const wrapper = fileURLToPath(new URL("../bin/agy-delegate", import.meta.url))
const doctor = fileURLToPath(new URL("../bin/agy-doctor", import.meta.url))
const outputLimit = 32_000
const timeoutPattern = /^[0-9]+[smh]?$/

export function delegationTimeout(input, fallback) {
  const timeout = input.timeout || fallback
  if (!timeoutPattern.test(timeout)) throw new Error("Timeout must be a duration such as 90s, 5m, or 0")
  return timeout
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
      if (event.action === "agy_edit" || event.action === "agy_job_cancel") event.effect = "ask"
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
    })
  },
}
