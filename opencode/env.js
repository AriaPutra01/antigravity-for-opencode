export function opencodeEnv() {
  const env = { ...process.env, AGY_IGNORE_CLAUDE_CONFIG: "1" }
  delete env.CLAUDE_CONFIG_DIR
  for (const key of Object.keys(env)) {
    if (key.startsWith("CLAUDE_PLUGIN_OPTION_")) delete env[key]
  }
  return env
}
