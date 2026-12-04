import { createHash } from "node:crypto"
import { lstat, mkdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { opencodeEnv } from "./env.js"

const jobScript = fileURLToPath(new URL("../bin/agy-job", import.meta.url))
const idPattern = /^\d{8}-\d{6}-\d+-\d+$/
const tiers = ["flash", "flash-lo", "pro"]

export async function jobRegistry(directory) {
  const workspace = await realpath(directory)
  const hash = createHash("sha256").update(workspace).digest("hex")
  const registry = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "antigravity-opencode", "jobs", hash)
  await mkdir(registry, { recursive: true, mode: 0o700 })
  const info = await lstat(registry)
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) {
    throw new Error("Job registry must be a private directory owned by the current user")
  }
  return registry
}

export async function registerJobs(ctx, runDelegate) {
  await ctx.tool.transform((editor) => {
    editor.add({
      name: "job",
      description: "Start or manage an Antigravity background job in this workspace. Never wait or poll. Edit jobs require approval and their diff must be inspected, including after cancellation.",
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["start", "list", "status", "result", "cancel"] },
          id: { type: "string", description: "Full job ID for status, result or cancel" },
          task: { type: "string", description: "Task for a new job" },
          mode: { type: "string", enum: ["read-only", "edit"] },
          tier: { type: "string", enum: tiers },
          timeout: { type: "string", description: "Wall-clock limit such as 10m, 600s, or 0 (default 25m)" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      options: { namespace: "agy", codemode: false },
      execute: async (input, context) => {
        if (!["start", "list", "status", "result", "cancel"].includes(input.action)) throw new Error("Invalid job action")
        if (input.action === "start") {
          if (typeof input.task !== "string" || !input.task.trim() || input.task.includes("\0") || Buffer.byteLength(input.task) > 32000) {
            throw new Error("A task of at most 32000 bytes is required")
          }
          if (input.mode && !["read-only", "edit"].includes(input.mode)) throw new Error("Invalid job mode")
          if (input.tier && !tiers.includes(input.tier)) throw new Error("Invalid job tier")
          if (input.timeout && !/^[0-9]+[smh]?$/.test(input.timeout)) throw new Error("Timeout must be a duration such as 90s, 5m, or 0")
        } else if (input.action !== "list" && (typeof input.id !== "string" || !idPattern.test(input.id))) {
          throw new Error("A full valid job ID is required")
        }

        const workspace = await realpath(ctx.location.directory)
        const edit = input.action === "start" && input.mode === "edit"
        const action = input.action === "cancel" ? "agy_job_cancel" : edit ? "agy_edit" : "agy_job"
        await ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          source: { type: "tool", messageID: context.messageID, id: context.id },
          action,
          resources: [workspace],
          save: action === "agy_edit" || action === "agy_job_cancel" ? [] : [workspace],
          metadata: {
            jobAction: input.action,
            ...(input.id ? { id: input.id } : {}),
            ...(input.action === "start" ? { task: input.task, mode: edit ? "edit" : "read-only" } : {}),
            ...(edit || input.action === "cancel" ? { warning: "Inspect the workspace and diff after completion, failure, or cancellation; edits may remain." } : {}),
          },
        })
        const registry = await jobRegistry(workspace)
        const env = { ...opencodeEnv(), ANTIGRAVITY_JOBS: registry }
        delete env.AGY_DELEGATE
        let args
        if (input.action === "start") {
          const restrictions = edit
            ? "Edit workspace files only. Do not run commands, shell, tests, linters, or git. Report files changed and limitations."
            : "Read-only: do not use command, run_command, shell, or terminal tools. Do not modify files. Use file-reading and search tools; report limitations."
          args = ["start", ...(edit
            ? ["--mode", "accept-edits", "--settings", '{"allowNonWorkspaceAccess":false,"permissions":{"deny":["command(*)"]}}']
            : ["--read-only"]), "--digest", "--dir", workspace, "--timeout", input.timeout || "25m", "--tier", input.tier || "flash", "--", `${input.task}\n\n${restrictions}`]
        } else {
          args = [input.action, ...(input.id ? [input.id] : [])]
        }
        if (context.signal.aborted) throw new Error("Job operation cancelled before starting")
        const warnInterrupted = () => {
          void ctx.session.synthetic({
            sessionID: context.sessionID,
            text: `Antigravity job ${input.action} was interrupted in ${workspace}. A job may still exist or be stopping; list jobs before retrying and inspect the workspace and diff for partial edits.`,
            resume: false,
          }).catch((error) => console.error("Could not record Antigravity job warning:", error))
        }
        if (input.action === "start" || input.action === "cancel") context.signal.addEventListener("abort", warnInterrupted, { once: true })
        let result
        try {
          result = await runDelegate("/bin/bash", ["-c", 'umask 077; exec "$@"', "agy-job", jobScript, ...args], workspace, context.signal, undefined, env)
        } finally {
          context.signal.removeEventListener("abort", warnInterrupted)
        }
        const note = input.action !== "start" || edit
          ? "\nFor edit jobs, inspect the workspace and diff even after failure or cancellation; changes may remain."
          : ""
        const status = input.action === "result" && result.code === 2 && result.stdout.includes("still running")
          ? "is still running"
          : result.code === 0 ? "completed" : `failed (exit ${result.code ?? result.killedBy})`
        return {
          content: `Antigravity job ${input.action} ${status}.\n${result.stdout}${result.stderr ? `\nDiagnostics:\n${result.stderr}` : ""}${result.truncated ? "\nOutput truncated." : ""}${note}`,
        }
      },
    })
  })
}
