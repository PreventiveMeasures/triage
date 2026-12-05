// The app's Trusted Types policy (index.html's CSP requires one), for the few
// HTML and script sinks outside Lit. Without Trusted Types (Node, an older
// browser) the markup is checked all the same and both return strings.
import { isAppMarkup, refusedMarkup } from './markup.js'

// Only markup this app writes (markup.js), checked inside the policy; anything
// else is set as its escaped text, and reported. Data always goes in as text.
const escapeText = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const checkedHTML = html => isAppMarkup(html) ? html : escapeText(refusedMarkup(String(html)))

const policy = globalThis.trustedTypes?.createPolicy('deepview', {
  createHTML: checkedHTML,
  // Same-origin scripts only (the brotli fallback's worker).
  createScriptURL: (url) => {
    const parsed = new URL(url, globalThis.location.href)
    if (parsed.origin !== globalThis.location.origin) throw new TypeError(`Not a same-origin script: ${parsed.href}`)
    return parsed.href
  },
})

export const trustedHTML = html => policy ? policy.createHTML(html) : checkedHTML(html)
export const trustedScriptURL = url => policy ? policy.createScriptURL(String(url)) : url
