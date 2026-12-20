// A lockfile's text read by @preventive/lockfile into the viewer's shape: `importers` by dir
// (`.` the project) and `packages` by key, each { name (packages only), version?, dependencies };
// a dependency is a key of `packages`, or `link:` and an importer's dir.

const mapValues = (record, map) => Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value)]))
const targets = (...lists) => lists.flatMap(list => Object.values(list))
const unique = list => [...new Set(list)]
const edgeTargets = edges => Object.values(edges).map(edge => edge.target).filter(target => target !== undefined)

// With `dev` (a risk scan's page, lockfile-why.js): an importer's dependencies
// only its devDependencies ask for, `devDependencies` where any, `other` those
// asked for otherwise; and a package only they reach, `dev`, as its reader tells.
function devOnly(withDev, dev, other) {
  if (!withDev) return {}
  const asked = new Set(other), only = unique(dev.filter(target => !asked.has(target)))
  return only.length > 0 ? { devDependencies: only } : {}
}
const devPackage = (withDev, pkg) => withDev && pkg.dev === true ? { dev: true } : {}

// A manifest's JSON object; null where it isn't one.
function manifestObject(manifest) {
  if (typeof manifest !== 'string') return null
  try {
    const json = JSON.parse(manifest)
    return json && typeof json === 'object' && !Array.isArray(json) ? json : null
  } catch {
    return null
  }
}

// The project, where a lockfile names nothing it asks for: it asks for what
// nothing else does, and for each package of a cycle nothing outside asks for,
// so every package is reached. Cycles are found by Kosaraju's algorithm.
function inferredProject(packages) {
  const keys = Object.keys(packages)
  const depsOf = key => packages[key].dependencies.filter(dep => dep !== key && Object.hasOwn(packages, dep))
  const finished = [], seen = new Set()
  for (const start of keys) {
    if (seen.has(start)) continue
    seen.add(start)
    const stack = [[start, depsOf(start).values()]]
    while (stack.length > 0) {
      const [key, deps] = stack.at(-1), step = deps.next()
      if (step.done) { finished.push(key); stack.pop() } else if (!seen.has(step.value)) {
        seen.add(step.value)
        stack.push([step.value, depsOf(step.value).values()])
      }
    }
  }
  const askedBy = new Map(keys.map(key => [key, []]))
  for (const key of keys) for (const dep of depsOf(key)) askedBy.get(dep).push(key)
  const component = new Map()
  for (const start of finished.toReversed()) {
    if (component.has(start)) continue
    component.set(start, start)
    for (const stack = [start]; stack.length > 0;) {
      for (const from of askedBy.get(stack.pop())) if (!component.has(from)) { component.set(from, start); stack.push(from) }
    }
  }
  const asked = new Set()
  for (const key of keys) for (const dep of depsOf(key)) if (component.get(dep) !== component.get(key)) asked.add(component.get(dep))
  return { '.': { dependencies: keys.filter(key => !asked.has(component.get(key))) } }
}

// What each package depends on where extras turn on more of it, settled to a
// fixed point. `edgesOf(key, extras)` gives a package's edges with those
// extras on, each { to: [keys], extras }.
function settledDependencies(keys, edgesOf) {
  const asked = new Map(keys.map(key => [key, new Set()]))
  for (let changed = true; changed;) {
    changed = false
    for (const key of keys) {
      for (const { to, extras } of edgesOf(key, asked.get(key))) {
        for (const target of to) {
          for (const extra of extras) {
            const set = asked.get(target)
            if (set && !set.has(extra)) { set.add(extra); changed = true }
          }
        }
      }
    }
  }
  return new Map(keys.map(key => [key, unique(edgesOf(key, asked.get(key)).flatMap(edge => edge.to)).filter(to => to !== key)]))
}

// Python's lockfiles may list a name more than once, each copy for its own
// markers: each goes by `name==version`, and by its place where that repeats.
function pythonKeys(packages) {
  const used = new Set()
  return packages.map((pkg, i) => {
    const key = pkg.version === undefined ? pkg.name : `${pkg.name}==${pkg.version}`
    const unused = used.has(key) ? `${key} (${i})` : key
    used.add(unused)
    return unused
  })
}
// A Python package's name as PEP 503 holds names alike.
const pythonName = name => name.toLowerCase().replaceAll(/[-_.]+/gu, '-')

// The project's package.json, where it reads as one of no workspaces.
function yarnProject(manifest) {
  const project = manifestObject(manifest)
  return project?.workspaces === undefined ? project : null
}

// What npm 6's project asks for in `fields`, by its package.json; null without one that parses.
function npmLegacyProject(manifest, packages, links, fields = ['dependencies', 'devDependencies', 'optionalDependencies']) {
  const project = manifestObject(manifest)
  if (!project) return null
  const names = fields.flatMap(field => project[field] && typeof project[field] === 'object' ? Object.keys(project[field]) : [])
  return unique(names.map(name => `node_modules/${name}`).flatMap(at => {
    if (Object.hasOwn(packages, at)) return [at]
    return Object.hasOwn(links, at) ? [`link:${links[at]}`] : []
  }))
}

// What npm 6's project asks for without its package.json (inferredProject).
// With `dev`, also what npm holds needed beyond devDependencies (`isDev` not)
// that nothing so needed asks for: only the project can, beyond its
// devDependencies; and what it asks for that only devDependencies need, they ask for (devOnly).
function npmLegacyInferred(packages, isDev, withDev) {
  const asked = inferredProject(packages)['.'].dependencies
  if (!withDev) return { dependencies: asked }
  const needed = inferredProject(Object.fromEntries(Object.entries(packages).filter(([at]) => !isDev(at))))['.'].dependencies
  return { dependencies: unique([...asked, ...needed]), ...devOnly(true, asked.filter(isDev), needed) }
}

// Each workspace an importer by its directory, each entry a package keyed by
// its first descriptor. Only the project's package.json is had, so only its
// devDependencies are told (devOnly), as locked-packages.ts yarn4Dev tells them.
async function yarn4(text, manifest, yarnrc, withDev) {
  const [{ parseYarn4Lockfile }, { parseYaml }] = await Promise.all([import('@preventive/lockfile/yarn4.js'), import('@preventive/lockfile/yaml.js')])
  const parsed = what => { try { return what() } catch { return null } }
  const config = typeof yarnrc === 'string' ? parsed(() => parseYaml(yarnrc)) : null, root = manifestObject(manifest)
  const strings = value => value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(each => typeof each === 'string')
  const { workspaces, packages } = parseYarn4Lockfile(text, { checkVersions: false, ...strings(root?.resolutions) && { resolutions: root.resolutions },
    ...strings(config?.catalog) && { catalog: config.catalog },
    ...config?.catalogs && typeof config.catalogs === 'object' && Object.values(config.catalogs).every(strings) && { catalogs: config.catalogs } })
  const dirs = new Map(Object.entries(workspaces).map(([dir, key]) => [packages[key], dir])), keys = new Map()
  for (const [key, pkg] of Object.entries(packages)) if (!keys.has(pkg)) keys.set(pkg, key)
  const nodeOf = target => dirs.has(packages[target]) ? `link:${dirs.get(packages[target])}` : keys.get(packages[target])
  const dependencies = pkg => Object.values(pkg.dependencies).map(nodeOf)
  const names = field => root?.[field] && typeof root[field] === 'object' ? Object.keys(root[field]) : []
  const devs = new Set(names('devDependencies')), needed = new Set([...names('dependencies'), ...names('optionalDependencies')])
  const projectDev = pkg => {
    const entries = Object.entries(pkg.dependencies), isDev = name => devs.has(name) && !needed.has(name)
    return devOnly(withDev, entries.filter(([name]) => isDev(name)).map(([, target]) => nodeOf(target)),
      entries.filter(([name]) => !isDev(name)).map(([, target]) => nodeOf(target)))
  }
  return {
    importers: Object.fromEntries(Object.entries(workspaces).map(([dir, key]) => [dir, {
      ...dir === '.' && typeof root?.version === 'string' && { version: root.version }, dependencies: dependencies(packages[key]),
      ...dir === '.' && root && projectDev(packages[key]) }])),
    packages: Object.fromEntries([...keys].filter(([pkg]) => !dirs.has(pkg)).map(([pkg, key]) => [key, { name: pkg.name, version: pkg.version, dependencies: dependencies(pkg) }])),
  }
}

// The packages locked that meet composer.json's requirements, dev included
// (`meeting`, by lowercase name); null without one that reads.
function composerRequires(manifest, meeting) {
  if (typeof manifest !== 'string') return null
  try {
    const json = JSON.parse(manifest)
    const names = [json?.require, json?.['require-dev']].flatMap(requires =>
      requires && typeof requires === 'object' && !Array.isArray(requires) ? Object.keys(requires) : [])
    return unique(names.flatMap(name => meeting(name.toLowerCase())))
  } catch {
    return null
  }
}

// By lockfileFormat's names. Versions go unchecked against ranges, as only
// what is locked is drawn.
const READERS = {
  // A dependency npm finds nowhere, or one a package bundles, has no target.
  // npm 6's names neither what the project asks for (its package.json does)
  // nor a tarball's or repository's package, named by its folder.
  async npm(text, manifest, { dev: withDev = false } = {}) {
    const { parseNpmLockfile } = await import('@preventive/lockfile/npm.js')
    const read = parseNpmLockfile(text, { checkVersions: false })
    if (read.lockfileVersion === 1) {
      const packages = Object.fromEntries(Object.entries(read.packages).map(([at, pkg]) => [at, {
        name: pkg.name ?? at.slice(at.lastIndexOf('node_modules/') + 'node_modules/'.length), version: pkg.version, dependencies: edgeTargets(pkg.requires),
        ...devPackage(withDev, pkg) }]))
      const named = fields => npmLegacyProject(manifest, read.packages, read.links, fields)
      const listed = named()
      const project = listed ? { dependencies: listed, ...devOnly(withDev, named(['devDependencies']), named(['dependencies', 'optionalDependencies'])) }
        : npmLegacyInferred(packages, at => read.packages[at].dev, withDev)
      return { importers: { ...mapValues(read.importers, importer => ({ dependencies: edgeTargets(importer.requires) })),
        '.': { ...read.version !== undefined && { version: read.version }, ...project } }, packages }
    }
    const edgesOf = (edges, dev) => edgeTargets(Object.values(edges).filter(edge => (edge.type === 'dev') === dev))
    return {
      importers: mapValues(read.importers, importer => ({ version: importer.version, dependencies: edgeTargets(importer.edges),
        ...devOnly(withDev, edgesOf(importer.edges, true), edgesOf(importer.edges, false)) })),
      packages: mapValues(read.packages, pkg => ({ name: pkg.name, version: pkg.version, dependencies: edgeTargets(pkg.edges), ...devPackage(withDev, pkg) })),
    }
  },

  // pnpm 11's env document (config dependencies, package manager) is no part
  // of the project's graph; with `env` (a risk scan's page) its packages join
  // the project's, keyed `env:`.
  async pnpm(text, _manifest, { env: withEnv = false, dev: withDev = false } = {}) {
    const { parsePnpmLockfile } = await import('@preventive/lockfile/pnpm.js')
    const { lockfile, env } = parsePnpmLockfile(text)
    const read = {
      importers: mapValues(lockfile?.importers ?? {}, importer => ({
        dependencies: targets(importer.dependencies, importer.devDependencies, importer.optionalDependencies),
        ...devOnly(withDev, targets(importer.devDependencies), targets(importer.dependencies, importer.optionalDependencies)),
      })),
      packages: mapValues(lockfile?.packages ?? {}, pkg => ({
        name: pkg.name, version: pkg.version, dependencies: targets(pkg.dependencies, pkg.optionalDependencies), ...devPackage(withDev, pkg),
      })),
    }
    if (!withEnv || !env) return read
    const envKey = key => `env:${key}`, project = env.importers?.['.'] ?? {}
    read.importers['.'] = { ...read.importers['.'], dependencies: [...read.importers['.']?.dependencies ?? [],
      ...targets(project.configDependencies ?? {}, project.packageManagerDependencies ?? {}).map(envKey)] }
    for (const [key, pkg] of Object.entries(env.packages ?? {})) {
      read.packages[envKey(key)] = { name: pkg.name, version: pkg.version, dependencies: targets(pkg.dependencies ?? {}, pkg.optionalDependencies ?? {}).map(envKey) }
    }
    return read
  },

  // Only the project's package.json says what it asks for; without one, or
  // with workspaces (whose package.json files aren't looked for), there are no importers.
  async yarn(text, manifest, { yarnrc, dev: withDev = false } = {}) {
    // Yarn 2 and later write another format, which only the text tells apart.
    if (/^__metadata:/mu.test(text)) return await yarn4(text, manifest, yarnrc, withDev)
    const { parseYarn1Lockfile } = await import('@preventive/lockfile/yarn1.js')
    const project = yarnProject(manifest)
    const { importers, packages } = parseYarn1Lockfile(text, { checkVersions: false, ...project && { manifests: { '.': project } } })
    // The patterns of one entry share its object: one node each, by its first.
    const keys = new Map()
    for (const [pattern, pkg] of Object.entries(packages)) if (!keys.has(pkg)) keys.set(pkg, pattern)
    const nodeOf = target => target.startsWith('link:') ? target : keys.get(packages[target])
    return {
      importers: mapValues(importers ?? {}, importer => ({ version: project.version,
        dependencies: targets(importer.dependencies, importer.devDependencies, importer.optionalDependencies).map(nodeOf),
        ...devOnly(withDev, targets(importer.devDependencies).map(nodeOf), targets(importer.dependencies, importer.optionalDependencies).map(nodeOf)) })),
      packages: Object.fromEntries([...keys].map(([pkg, key]) => [key, {
        // Yarn 1 names an alias, `my-q@npm:q@^1.5.1`, by its own name.
        name: /@npm:((?:@[^/@]+\/)?[^/@]+)/u.exec(pkg.patterns[0] ?? '')?.[1] ?? pkg.name,
        version: pkg.version,
        dependencies: targets(pkg.dependencies, pkg.optionalDependencies).map(nodeOf),
        ...devPackage(withDev, pkg),
      }])),
    }
  },

  // Gems ask for each other by name, each locked once per platform, a copy
  // each, at its version and platform as RubyGems names it.
  async bundler(text) {
    const { parseGemfileLock } = await import('@preventive/lockfile/bundler.js')
    const { specs, gems, dependencies } = parseGemfileLock(text)
    const locked = name => Object.hasOwn(gems, name) ? gems[name] : []
    return {
      importers: { '.': { dependencies: Object.keys(dependencies).flatMap(locked) } },
      packages: mapValues(specs, spec => ({ name: spec.name, version: spec.platform === 'ruby' ? spec.version : `${spec.version}-${spec.platform}`,
        dependencies: Object.keys(spec.dependencies).flatMap(locked) })),
    }
  },

  // A crate of no source is the workspace's own: an importer by its name (a
  // Cargo.lock names no directories), or its key where two share one.
  async cargo(text) {
    const { parseCargoLock } = await import('@preventive/lockfile/cargo.js')
    const entries = Object.entries(parseCargoLock(text).packages)
    const local = entries.filter(([, pkg]) => pkg.source === undefined)
    const named = new Map()
    for (const [, pkg] of local) named.set(pkg.name, (named.get(pkg.name) ?? 0) + 1)
    const dirs = new Map(local.map(([key, pkg]) => [key, named.get(pkg.name) > 1 ? key : pkg.name]))
    const target = key => dirs.has(key) ? `link:${dirs.get(key)}` : key
    return {
      importers: Object.fromEntries(local.map(([key, pkg]) => [dirs.get(key), { version: pkg.version, dependencies: pkg.dependencies.map(target) }])),
      packages: Object.fromEntries(entries.filter(([key]) => !dirs.has(key)).map(([key, pkg]) =>
        [key, { name: pkg.name, version: pkg.version, dependencies: pkg.dependencies.map(target) }])),
    }
  },

  // A subspec (`Firebase/Core`) is a copy of its root's package. A podspec's
  // dependencies cover every platform, so pods not installed are left out.
  async cocoapods(text) {
    const { parsePodfileLock } = await import('@preventive/lockfile/cocoapods.js')
    const { pods, dependencies } = await parsePodfileLock(text)
    const installed = ({ name }) => Object.hasOwn(pods, name) ? [name] : []
    return {
      importers: { '.': { dependencies: unique(dependencies.flatMap(installed)) } },
      packages: mapValues(pods, pod => ({ name: pod.root, version: pod.version, dependencies: unique(pod.dependencies.flatMap(installed)) })),
    }
  },

  // What the project requires is in its composer.json, not the lockfile. A
  // platform requirement (PHP, an extension) is met by no package.
  async composer(text, manifest) {
    const { parseComposerLock } = await import('@preventive/lockfile/composer.js')
    const locked = parseComposerLock(text).packages
    const packages = mapValues(locked, pkg => ({ name: pkg.name, version: pkg.version,
      dependencies: unique(Object.values(pkg.require).flatMap(require => require.targets)) }))
    // As Composer does: by the package of its name, else by each that
    // provides it (psr/log-implementation) or replaces it (illuminate/*).
    const providers = new Map()
    for (const [key, pkg] of Object.entries(locked)) {
      for (const name of [...Object.keys(pkg.provide), ...Object.keys(pkg.replace)]) providers.set(name, [...providers.get(name) ?? [], key])
    }
    const required = composerRequires(manifest, name => Object.hasOwn(packages, name) ? [name] : providers.get(name) ?? [])
    return { importers: required ? { '.': { dependencies: required } } : inferredProject(packages), packages }
  },

  // What the project asks for is in its pyproject.toml, not the lockfile. An
  // optional dependency is turned on only by an extra a dependent asks for.
  async poetry(text) {
    const { parsePoetryLock } = await import('@preventive/lockfile/poetry.js')
    const list = parsePoetryLock(text).packages
    const keys = pythonKeys(list)
    const byName = Map.groupBy(keys, (key, i) => pythonName(list[i].name))
    const index = new Map(keys.map((key, i) => [key, list[i]]))
    const dependencies = settledDependencies(keys, (key, extras) => {
      const pkg = index.get(key)
      // An extra lists requirements in PEP 508's text, its name first.
      const turnedOn = new Set([...extras].flatMap(extra => (pkg.extras[extra] ?? []).map(req => pythonName(/^[\w.-]+/u.exec(req)?.[0] ?? ''))))
      return Object.entries(pkg.dependencies).filter(([name, deps]) => deps.some(dep => !dep.optional) || turnedOn.has(pythonName(name)))
        .map(([name, deps]) => ({ to: byName.get(pythonName(name)) ?? [], extras: unique(deps.flatMap(dep => dep.extras)) }))
    })
    const packages = Object.fromEntries(keys.map((key, i) => [key, { name: list[i].name, version: list[i].version, dependencies: dependencies.get(key) }]))
    return { importers: inferredProject(packages), packages }
  },

  // The workspace's own packages are importers by directory, with every extra
  // and group on; another package's extras are those its dependents ask for.
  async uv(text) {
    const { parseUvLock } = await import('@preventive/lockfile/uv.js')
    const { packages: locked, members } = parseUvLock(text)
    const own = new Map(members.map(key => [key, locked[key].source.path ?? key]))
    const keys = Object.keys(locked)
    const dependencies = settledDependencies(keys, (key, extras) => {
      const pkg = locked[key]
      const extra = own.has(key) ? [...Object.values(pkg.optionalDependencies), ...Object.values(pkg.devDependencies)].flat()
        : [...extras].flatMap(name => pkg.optionalDependencies[name] ?? [])
      return [...pkg.dependencies, ...extra].map(dep => ({ to: [dep.package], extras: dep.extras }))
    })
    const target = key => own.has(key) ? `link:${own.get(key)}` : key
    const packages = Object.fromEntries(keys.filter(key => !own.has(key)).map(key =>
      [key, { name: locked[key].name, version: locked[key].version, dependencies: dependencies.get(key).map(target) }]))
    const importers = Object.fromEntries(members.map(key => [own.get(key), { version: locked[key].version, dependencies: dependencies.get(key).map(target) }]))
    return { importers: members.length > 0 ? importers : inferredProject(packages), packages }
  },

  // A pylock.toml may say what each package depends on, by its place; one
  // that doesn't, as uv's doesn't, draws the project asking for each.
  async pylock(text) {
    const { parsePylock } = await import('@preventive/lockfile/pylock.js')
    const list = parsePylock(text).packages
    const keys = pythonKeys(list)
    const packages = Object.fromEntries(keys.map((key, i) =>
      [key, { name: list[i].name, version: list[i].version, dependencies: unique(list[i].dependencies.map(at => keys[at])) }]))
    return { importers: inferredProject(packages), packages }
  },

  // Soldeer installs what the project asks for alone, none of their own.
  async soldeer(text) {
    const { parseSoldeerLockfile } = await import('@preventive/lockfile/soldeer.js')
    const packages = Object.fromEntries(Object.values(parseSoldeerLockfile(text).dependencies).map(dep =>
      [`${dep.name}@${dep.version}`, { name: dep.name, version: dep.version, dependencies: [] }]))
    return { importers: { '.': { dependencies: Object.keys(packages) } }, packages }
  },

  // forge's git submodules, by path, each named by its directory, at its tag,
  // its branch and commit, or its commit; their own aren't recorded.
  async foundry(text) {
    const { parseFoundryLockfile } = await import('@preventive/lockfile/foundry.js')
    const packages = Object.fromEntries(Object.entries(parseFoundryLockfile(text).dependencies).map(([path, dep]) => [path, {
      name: path.slice(path.lastIndexOf('/') + 1),
      version: dep.type === 'tag' ? dep.name : dep.type === 'branch' ? `${dep.name}@${dep.rev.slice(0, 7)}` : dep.rev.slice(0, 12),
      dependencies: [],
    }]))
    return { importers: { '.': { dependencies: Object.keys(packages) } }, packages }
  },
}

// `manifest` and `yarnrc` are the texts lockfileManifest and lockfileConfig
// name; `env` adds pnpm's env document's packages; `dev` tells what only
// devDependencies need (devOnly) of npm's, pnpm's and Yarn's.
export async function readLockfile(format, text, { manifest, yarnrc, env = false, dev = false } = {}) {
  if (!Object.hasOwn(READERS, format)) throw new TypeError(`readLockfile: ${format} lockfiles are not read`)
  return await READERS[format](text, manifest, { env, yarnrc, dev })
}
