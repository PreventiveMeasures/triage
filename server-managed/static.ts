import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type StaticHandler, loadStatic } from '../server-e2e/static.ts'
import { REPOSITORY_ACTIVITY_TABS, parseManagedRoute } from '../common/managed/routes.js'

// A deep page URL must still resolve every asset at the app root. Preload
// headers resolve against the request URL, so their hrefs must be absolute too.
export function managedPageHtml(html: string): string {
  return html.replaceAll(/(href|src)="\.\//gu, '$1="/')
}

// The modules an Activity view needs besides index.html's own, as build.js lists
// them, as Link values; none where it lists none.
function activityPreload(staticDir: string): string | null {
  try {
    const names = JSON.parse(readFileSync(join(staticDir, 'activity-preload.json'), 'utf8')) as string[]
    return names.map(name => `</${name}>; rel="modulepreload"`).join(', ')
  } catch { return null }
}

export function loadManagedStatic(staticDir: string, { indexOnly = false, scanServer = null }: { indexOnly?: boolean, scanServer?: string | null } = {}): StaticHandler {
  const serve = loadStatic(staticDir, scanServer, { transformIndex: managedPageHtml, indexOnly })
  const preload = activityPreload(staticDir)
  return (req, res) => {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return false
    const url = new URL(req.url, 'http://localhost')
    let path
    try { path = decodeURIComponent(url.pathname) } catch { return false }
    // No API request, including an unknown API route, may receive app HTML.
    if (path === '/api' || path.startsWith('/api/')) return false
    if (serve(req, res)) return true
    if (req.method !== 'GET' && req.method !== 'HEAD') return false
    const route = parseManagedRoute(url)
    // Finding IDs can contain dots (including URL-shaped IDs). Recognised
    // pages still receive HTML; missing assets retain a 404.
    if (path.split('/').at(-1)?.includes('.') && !route) return false
    const activity = route?.view === 'repository-code' && REPOSITORY_ACTIVITY_TABS.has(route.bundleTab ?? '')
    const original = req.url
    req.url = '/'
    try { return serve(req, res, activity ? preload : null) } finally { req.url = original }
  }
}
