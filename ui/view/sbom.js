// CycloneDX (1.5) and SPDX (2.3) JSON straight from a parsed stasis bundle's
// `modules` inventory. A flat inventory: the bundle inlines the transitive set
// without per-edge provenance, so no edges beyond root → component are claimed.

import { moduleEcosystem } from './bundle-source-tree.js'

// The SBOM's creating tool: this package.
const TOOL_NAME = '@preventive/triage'

// The ecosystems a purl type names. Soldeer has none, and a crate vendored from
// git or a package installed from a directory may be no registry's.
const PURL_TYPES = new Set(['npm', 'cargo', 'composer', 'github'])

// `pkg:npm/%40scope/pkg@1.2.3`, null where no type names the ecosystem. Names
// are lowercased, but a crate's; an npm scope, Composer vendor or GitHub owner
// is a percent-encoded namespace; the version is percent-encoded (so a
// build-metadata `+` survives) but not lowercased, being case-sensitive.
function purlOf(ecosystem, name, version) {
  if (!PURL_TYPES.has(ecosystem)) return null
  const cased = ecosystem === 'cargo' ? name : name.toLowerCase()
  const slash = ecosystem !== 'npm' || cased.startsWith('@') ? cased.indexOf('/') : -1
  const path = slash > 0 ? `${encodeURIComponent(cased.slice(0, slash))}/${encodeURIComponent(cased.slice(slash + 1))}` : encodeURIComponent(cased)
  return `pkg:${ecosystem}/${path}@${encodeURIComponent(version)}`
}

// A bundle's name without its stasis suffix (`ses.stasis.code.br` or
// `ses.stasis.tgz` → `ses`), else without its last extension, else unchanged.
export function sbomBaseName(name) {
  const stasis = /^(.*?)\.stasis\.(?:(?:code|resources)\.br|tgz)$/u.exec(name)
  if (stasis) return stasis[1]
  return name.replace(/\.[^.]+$/u, '') || name
}

// A module carrying a concrete name and version.
const named = (info) => info?.name && typeof info.version === 'string' && info.version

// Every named module, de-duped by ecosystem, name and version: its purl, else
// all three, which is its `ref` in a document. On a collision the workspace
// root (`.`) claims the slot, so a package pulling a registry copy of itself
// stays the document root. Empty for sourcemaps and v0 bundles.
export function bundleSbomComponents(details) {
  const out = []
  if (details?.kind !== 'stasis' || !details.bundle?.modules) return out
  const indexByRef = new Map()
  for (const [dir, info] of details.bundle.modules) {
    if (!named(info)) continue
    const { name, version } = info, ecosystem = moduleEcosystem(dir, info) ?? 'npm'
    const purl = purlOf(ecosystem, name, version), ref = purl ?? `${ecosystem}:${name}@${version}`
    const seenAt = indexByRef.get(ref)
    if (seenAt !== undefined) {
      if (dir === '.') out[seenAt].dir = '.'
      continue
    }
    indexByRef.set(ref, out.length)
    out.push({ name, version, dir, purl, ref })
  }
  return out
}

// Whether a parsed Stasis bundle has a module `test(dir, info)` takes; sourcemaps have none.
export function someModule(details, test) {
  if (details?.kind !== 'stasis' || !details.bundle?.modules) return false
  for (const [dir, info] of details.bundle.modules) {
    if (test(dir, info)) return true
  }
  return false
}

// The render path's cheap check (the Overview's SBOM buttons), without
// building the component list.
export const bundleHasSbomComponents = details => someModule(details, (dir, info) => named(info))

// The workspace root (the `.` module) and the rest. Without one (a
// `scope: node_modules` bundle) the root is made from the bundle's name,
// so the document still describes something.
function splitRoot(components, entry) {
  const rootComp = components.find((c) => c.dir === '.') ?? null
  const rest = rootComp ? components.filter((c) => c !== rootComp) : components
  if (rootComp) return { root: rootComp, rest }
  const name = sbomBaseName(entry?.name ?? 'bundle')
  return { root: { name, version: null, purl: null, ref: `application:${name}` }, rest }
}

const newUuid = (uuid) => uuid ?? globalThis.crypto.randomUUID()

// CycloneDX 1.5: the root is the metadata component (an application),
// every other package a library. Pretty-printed, with a trailing newline.
export function bundleToCycloneDx(details, entry, { now = new Date(), uuid } = {}) {
  const components = bundleSbomComponents(details)
  const { root, rest } = splitRoot(components, entry)
  const rootComponent = { type: 'application', 'bom-ref': root.ref, name: root.name }
  if (root.version) rootComponent.version = root.version
  if (root.purl) rootComponent.purl = root.purl
  const doc = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${newUuid(uuid)}`,
    version: 1,
    metadata: {
      timestamp: now.toISOString(),
      tools: { components: [{ type: 'application', name: TOOL_NAME }] },
      component: rootComponent,
    },
    components: rest.map((c) => ({ type: 'library', 'bom-ref': c.ref, name: c.name, version: c.version, ...c.purl && { purl: c.purl } })),
  }
  return `${JSON.stringify(doc, null, 2)}\n`
}

// SPDX 2.3: the DOCUMENT DESCRIBES the root, which DEPENDS_ON each component.
// License and download fields are NOASSERTION (no stasis bundle records them);
// `created` is trimmed to whole seconds, as SPDX requires.
export function bundleToSpdx(details, entry, { now = new Date(), uuid } = {}) {
  const components = bundleSbomComponents(details)
  const { root, rest } = splitRoot(components, entry)
  const docName = sbomBaseName(entry?.name ?? 'bundle')
  const created = now.toISOString().replace(/\.\d{3}Z$/u, 'Z')

  const mkPackage = (spdxId, name, version, purl) => {
    const pkg = {
      SPDXID: spdxId,
      name,
      downloadLocation: 'NOASSERTION',
      filesAnalyzed: false,
      licenseConcluded: 'NOASSERTION',
      licenseDeclared: 'NOASSERTION',
      copyrightText: 'NOASSERTION',
    }
    if (version) pkg.versionInfo = version
    if (purl) pkg.externalRefs = [{ referenceCategory: 'PACKAGE-MANAGER', referenceType: 'purl', referenceLocator: purl }]
    return pkg
  }

  const rootId = 'SPDXRef-Package-root'
  const packages = [mkPackage(rootId, root.name, root.version, root.purl)]
  const relationships = [
    { spdxElementId: 'SPDXRef-DOCUMENT', relationshipType: 'DESCRIBES', relatedSpdxElement: rootId },
  ]
  rest.forEach((c, i) => {
    const id = `SPDXRef-Package-${i + 1}`
    packages.push(mkPackage(id, c.name, c.version, c.purl))
    relationships.push({ spdxElementId: rootId, relationshipType: 'DEPENDS_ON', relatedSpdxElement: id })
  })

  const doc = {
    spdxVersion: 'SPDX-2.3',
    dataLicense: 'CC0-1.0',
    SPDXID: 'SPDXRef-DOCUMENT',
    name: docName,
    documentNamespace: `https://spdx.org/spdxdocs/${encodeURIComponent(docName)}-${newUuid(uuid)}`,
    creationInfo: {
      created,
      creators: [`Tool: ${TOOL_NAME}`],
    },
    packages,
    relationships,
  }
  return `${JSON.stringify(doc, null, 2)}\n`
}
