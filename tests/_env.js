// The process's environment as `values` alone, until the test ends.
export function onlyEnv(t, values) {
  const before = { ...process.env }
  const replace = env => {
    for (const name of Object.keys(process.env)) delete process.env[name]
    Object.assign(process.env, env)
  }
  t.after(() => replace(before))
  replace(values)
}
