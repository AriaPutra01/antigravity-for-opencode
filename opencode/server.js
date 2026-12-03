import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const wrapper = fileURLToPath(new URL("../bin/agy-delegate", import.meta.url))
const outputLimit = 32_000

export function runDelegate(executable, args, cwd, signal, input) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Delegation cancelled"))
    const child = spawn(executable, args, {
      cwd,
      env: process.env,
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
            "--timeout", "5m", "--tier", input.tier || "flash", "-",
          ], ctx.location.directory, context.signal,
          `${input.task}\n\nRead-only constraints: Do not use command, run_command, shell, or terminal tools. Use available file-reading and search tools instead. Do not modify files. If the task cannot be completed without a command, report the limitation and stop.`)
          const status = result.code === 0 ? "completed" : `failed (exit ${result.code ?? result.killedBy})`
          return {
            content: `Antigravity ${status}.\n${result.stdout}\n${result.stderr ? `Diagnostics:\n${result.stderr}` : ""}${result.truncated ? "\nOutput truncated." : ""}`,
          }
        },
      })
    })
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
    })
  },
}
