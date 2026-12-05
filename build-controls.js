// esbuild and oxc-minify print most C0 controls (and DEL) raw inside strings,
// which risk/files/characters.js flags as hidden text in out/. Write each back
// as `\xHH`: in minified code they only occur in strings, templates or regexes.
const RAW_CONTROLS = /[\0-\x08\v\f\x0e-\x1f\x7f]/gu
export const escapedControls = text => text.replace(RAW_CONTROLS, char => `\\x${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
