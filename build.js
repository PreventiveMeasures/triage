// esbuild driver. Not the bare CLI: Lit components import their `.css` as text
// (for shadow DOM via unsafeCSS) while `ui/*.css` entries bundle as stylesheets,
// which one `--loader:.css=...` flag can't express.
import * as esbuild from 'esbuild'
import { createHash } from 'node:crypto'
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, resolve as resolvePath, dirname } from 'node:path'
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { minify as oxcMinify } from 'oxc-minify'
import { escapedControls } from './build-controls.js'
import { minifyLitSource } from './build-lit-minify.js'
import { litSvgAsHtml } from './build-lit-svg.js'
import { parseManagedRoute } from './common/managed/routes.js'
import { managedPageHtml } from './server-managed/static.ts'
import { DEFAULT_SCAN_SERVER } from './common/scan-server.ts'
import { configuredScanServer, scanServerHtml } from './server-common/scan-config.ts'

// esbuild's top-level `minify` doesn't reach text-loaded contents, so prod
// builds minify each shadow-DOM stylesheet here. Serve skips it for devtools.
const litCssAsText = ({ minify } = {}) => ({
  name: 'lit-css-as-text',
  setup(build) {
    build.onResolve({ filter: /\.css$/ }, (args) => {
      // Entry points have no importer and keep the default css loader.
      if (!args.importer?.endsWith('.js')) return null
      return { path: resolvePath(dirname(args.importer), args.path), namespace: 'lit-css' }
    })
    build.onLoad({ filter: /.*/, namespace: 'lit-css' }, async (args) => {
      let contents = await readFile(args.path, 'utf8')
      if (minify) contents = (await esbuild.transform(contents, { loader: 'css', minify: true })).code
      return { contents, loader: 'text' }
    })
  },
})

// Minifies the static parts of Lit `html`/`css` templates (build-lit-minify.js).
// Build only, so serve keeps readable templates; node_modules is skipped.
const minifyLitTemplates = {
  name: 'minify-lit-templates',
  setup(build) {
    build.onLoad({ filter: /\.js$/ }, async (args) => {
      if (args.path.includes('/node_modules/')) return null
      const source = await readFile(args.path, 'utf8')
      try {
        const code = minifyLitSource(source, args.path)
        return code === null ? null : { contents: code, loader: 'js' }
      } catch (err) {
        return {
          contents: source,
          loader: 'js',
          warnings: [{ text: `minify-html-literals skipped: ${err.message}` }],
        }
      }
    })
  },
}

// The scripts pages name in their HTML; every other of ui/*.js is a lazy entry (ui/view/lazy-entry.js).
const PAGE_SCRIPTS = new Set(['view.js', 'logs.js', 'github-issue-authorized.js'])

const mode = process.argv[2] ?? 'build'
if (mode === 'build') {
  // Chunk names carry a content hash, so a rebuild adds files rather than
  // overwriting them. Start from an empty out/: anything left over would be
  // served by the static servers and published via `out/chunk-*.js`.
  await rm('out', { recursive: true, force: true })
  // The brotli fallback builds alone, without splitting: its worker runs under
  // `default-src 'none'` (server-e2e/static.ts), and Firefox applies that to a
  // module worker's static imports, so importing a shared chunk would kill it.
  const scripts = (await readdir('ui')).filter(name => name.endsWith('.js') && name !== 'brotli-fallback.js').map(name => `ui/${name}`)
  const [{ metafile }, { metafile: fallbackMetafile }] = await Promise.all([esbuild.build({
    bundle: true,
    plugins: [minifyLitTemplates, litCssAsText({ minify: true }), litSvgAsHtml],
    entryPoints: [...scripts, 'ui/*.css', 'ui/*.html', 'ui/*.svg', 'ui/*.webmanifest'],
    loader: { '.html': 'copy', '.svg': 'copy', '.webmanifest': 'copy' },
    outdir: 'out',
    minify: true,
    format: 'esm',
    // Shared code lands once in a chunk, so lazy bundles share view.js's module
    // instances. The fixed `chunk-` prefix is in package.json `files`.
    splitting: true,
    chunkNames: 'chunk-[hash]',
    metafile: true,
  }), esbuild.build({
    bundle: true,
    entryPoints: ['ui/brotli-fallback.js'],
    outdir: 'out',
    minify: true,
    // ESM keeps its `brotliDecompress` export for the dynamic import; the
    // IIFE default drops it. view/brotli-decompress.js spawns it as a module.
    format: 'esm',
    metafile: true,
  })])
  if (fallbackMetafile.outputs['out/brotli-fallback.js'].imports.length) throw new Error('out/brotli-fallback.js imports a module, which its worker may not load')
  const outputs = { ...metafile.outputs, ...fallbackMetafile.outputs }
  // One module, one output: a copy in a lazy entry would be a second lit, a
  // second set of custom elements and a second client state.
  const owners = new Map()
  for (const [output, { inputs }] of Object.entries(outputs)) {
    if (!output.endsWith('.js')) continue
    for (const input of Object.keys(inputs)) {
      if (owners.has(input)) throw new Error(`${input} is in both ${owners.get(input)} and ${output}`)
      owners.set(input, output)
    }
  }
  // oxc-minify compresses esbuild's output further (~2.6% under Brotli). Chunk
  // names stay esbuild's hashes, which is fine: static servers revalidate by ETag.
  const minify = async (path, head = '') => {
    const { code, errors } = await oxcMinify(path, head + await readFile(path, 'utf8'), { module: true, codegen: { legalComments: 'inline' } })
    if (errors.length) throw new Error(`oxc-minify failed on ${path}: ${errors.map(e => e.message).join('; ')}`)
    await writeFile(path, escapedControls(code))
  }
  await Promise.all(Object.keys(outputs).filter(path => path.endsWith('.js') && path !== 'out/view.js').map(path => minify(path)))
  // A lazy entry's file is named by what it holds, the names of the chunks it imports with it, so
  // a page open since another build asks for that build's and never mixes in this one's. Named as
  // chunks are, for package.json `files`; its plain name stays for pages that ask by it.
  const lazyFiles = Object.fromEntries(await Promise.all(scripts.map(path => basename(path)).filter(name => !PAGE_SCRIPTS.has(name)).map(async name => {
    const hash = createHash('sha256').update(await readFile(`out/${name}`)).digest('hex').slice(0, 10)
    const file = `chunk-${basename(name, '.js')}-${hash}.js`
    await rename(`out/${name}`, `out/${file}`)
    await writeFile(`out/${name}`, `export * from './${file}'\n`)
    return [`./${name}`, `./${file}`]
  })))
  // view.js itself is told the names (`LAZY_FILES` there): a chunk's own name wouldn't change with them.
  await minify('out/view.js', `const LAZY_FILES = ${JSON.stringify(lazyFiles)};`)
  // Preload view.js's chunks beside it so they download in parallel (the
  // static server lifts these into a Link header).
  const chunks = metafile.outputs['out/view.js'].imports.filter(i => i.kind === 'import-statement').map(i => basename(i.path))
  // What a page opening on an Activity view loads besides, which it learns a file at a time: its
  // server names them all up front (server-managed/static.ts).
  const loads = (path, seen = new Set()) => {
    for (const { path: next, kind } of metafile.outputs[path].imports) if (kind === 'import-statement' && !seen.has(next)) loads(next, seen.add(next))
    return seen
  }
  const held = loads('out/view.js')
  const activity = new Set(['client-managed.js', 'activity.js'].flatMap(name => [lazyFiles[`./${name}`], ...[...loads(`out/${name}`)].filter(path => !held.has(path))]))
  await writeFile('out/activity-preload.json', JSON.stringify([...activity].map(path => basename(path))))
  const index = await readFile('out/index.html', 'utf8')
  const preload = '<link rel="modulepreload" href="./view.js" />'
  if (!index.includes(preload)) throw new Error('out/index.html lost its view.js modulepreload')
  await writeFile('out/index.html', index.replace(preload, [preload, ...chunks.map(c => `<link rel="modulepreload" href="./${c}" />`)].join('\n')))
} else if (mode === 'serve') {
  const scanServer = configuredScanServer(process.env['DEEPVIEW_SCAN_SERVER']) ?? DEFAULT_SCAN_SERVER
  // esbuild builds js/css in memory, overlaid on the static `ui/` tree. HTML
  // is not an entry point: with `outdir: 'ui'` it would write over the source.
  const ctx = await esbuild.context({
    bundle: true,
    plugins: [litCssAsText(), litSvgAsHtml],
    entryPoints: ['ui/*.js', 'ui/*.css'],
    outdir: 'ui',
    // What the CLI's --serve implies: in memory, and allowOverwrite to pass the
    // "refusing to overwrite input file" check that runs before any write.
    write: false,
    allowOverwrite: true,
    format: 'esm',
    splitting: true,
    chunkNames: 'chunk-[hash]',
  })
  // esbuild sits behind the proxy below, the one dev origin, so the UI uses
  // relative URLs without CORS, as production does behind nginx.
  const esb = await ctx.serve({ host: '127.0.0.1', port: 0, servedir: 'ui' })

  // Defaults match server-e2e/index.ts's own HOST and PORT.
  const backendHost = process.env['BACKEND_HOST'] ?? '127.0.0.1'
  const backendPort = Number(process.env['BACKEND_PORT'] ?? 8765)
  const proxyHost = process.env['PROXY_HOST'] ?? '127.0.0.1'
  const proxyPort = Number(process.env['PROXY_PORT'] ?? 8000)

  // Keep in sync with server-e2e's `WS_UPGRADE_PATH` and `matchRoute`.
  const isApi = (url) => typeof url === 'string' && /^\/api(?:[/?]|$)/u.test(url)

  const proxy = createServer((req, res) => {
    // Apply the E2E static server's HTML transform to the source index.html.
    const url = URL.parse(req.url ?? '/', 'http://dev.invalid')
    // `//` doesn't parse: it reads as a URL with an empty host.
    if (url === null) { res.writeHead(404); res.end(); return }
    const index = ['/', '/index.html'].includes(url.pathname)
    const managedPage = !index && parseManagedRoute(url) != null
    if (((scanServer && index) || managedPage) && ['GET', 'HEAD'].includes(req.method)) {
      void readFile('ui/index.html', 'utf8').then(html => {
        const configuredHtml = scanServerHtml(html, scanServer, { advertise: true })
        const body = managedPage ? managedPageHtml(configuredHtml) : configuredHtml
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(req.method === 'HEAD' ? undefined : body)
      }).catch(err => { res.writeHead(500); res.end(String(err)) })
      return
    }
    const target = isApi(req.url) ? { host: backendHost, port: backendPort, label: 'backend' } : { host: esb.host, port: esb.port, label: 'esbuild' }
    const upstream = httpRequest({ host: target.host, port: target.port, method: req.method, path: req.url, headers: req.headers }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      upstreamRes.pipe(res)
      // pipe() doesn't pass on a cut connection, so an event stream would never reconnect.
      upstreamRes.on('close', () => { if (!upstreamRes.complete) res.destroy() })
    })
    upstream.on('error', (err) => {
      // A readable 502 for the common case of the backend not started yet.
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(502, { 'content-type': 'text/plain' })
      res.end(`Dev proxy: ${target.label} (${target.host}:${target.port}) unreachable — ${err.message}\n`)
    })
    req.on('error', () => { upstream.destroy() })
    res.on('close', () => { upstream.destroy() })
    req.pipe(upstream)
  })

  // WS upgrades replay the request onto a raw TCP socket, sturdier than
  // http.request's 101 handling. esbuild never upgrades, so non-/api ones drop.
  proxy.on('upgrade', (req, clientSocket, head) => {
    if (!isApi(req.url)) { clientSocket.destroy(); return }
    const upstream = netConnect(backendPort, backendHost, () => {
      let headers = ''
      // rawHeaders keeps the casing and duplicates the handshake may rely on.
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headers += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`
      }
      upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${headers}\r\n`)
      if (head.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })

  proxy.listen(proxyPort, proxyHost, () => {
    console.log(`dev proxy: http://${proxyHost}:${proxy.address().port} → esbuild :${esb.port}, /api/* → ${backendHost}:${backendPort}`)
  })
} else {
  console.error(`unknown mode: ${mode}`)
  process.exit(1)
}
