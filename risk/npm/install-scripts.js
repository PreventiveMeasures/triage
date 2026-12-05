// The scripts npm runs as it installs a package from the registry, in order;
// not `prepare`, which runs only for a local or git install.
export const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall']

// `[script, command]` pairs, plus the `node-gyp rebuild` npm runs for a root
// `binding.gyp` when there is no preinstall or install script.
export function installScripts(scripts, bindingGyp = false) {
  const named = { ...scripts }
  if (!named.preinstall && !named.install && bindingGyp) named.install = 'node-gyp rebuild'
  return INSTALL_SCRIPTS.filter(script => typeof named[script] === 'string').map(script => [script, named[script]])
}

// `paths`: the version's files, a list or a set.
export function npmInstallScripts(manifest, paths = []) {
  return installScripts(manifest?.installScripts, Boolean(paths && (paths instanceof Set ? paths.has('binding.gyp') : paths.includes('binding.gyp'))))
}

// npm drops a leading byte order mark; invalid JSON names none.
export function packageJsonInstallScripts(text, bindingGyp = false) {
  let json = null
  try { json = typeof text === 'string' ? JSON.parse(text.replace(/^\uFEFF/u, '')) : null } catch {}
  return installScripts(json?.scripts, bindingGyp)
}
