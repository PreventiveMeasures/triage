// The exfiltration-prone services a version's files name, as risk reads them
// (risk/files/hosts.js), and their tags.
import { html, nothing } from 'lit'
import { EXFILTRATION, npmHostSeverity, npmHostTags } from '../../risk/files/hosts.js'
import { fileRiskOf } from './file-risk.js'
import { linesNote, opensAt } from './file-runs-code.js'

export const npmFileExfiltration = (details, path) => fileRiskOf(details, path).exfiltration

// `webhook.site, Telegram`: the services any of `founds` names, in EXFILTRATION order.
export const npmExfiltrationNames = founds => [...EXFILTRATION].filter(([service]) => founds.some(found => found.has(service))).map(([, { name }]) => name).join(', ')

// `Telegram (line 3, new)`: with `was`, a service it didn't name is new.
export const npmExfiltrationSaid = (found, was) => [...found].map(([service, lines]) =>
  `${EXFILTRATION.get(service).name} (${linesNote(lines)}${was !== undefined && !was?.has(service) ? ', new' : ''})`).join(', ')

const TAG_NOTES = new Map([
  ['Exfiltration', 'Names a host that catches what is sent to it, as malicious packages send what they take to'],
  ['Remote', 'Names a service malicious packages send what they take to, or fetch what they run from, though code may well use it'],
  ['IP lookup', 'Looks up the machine\'s public address, as malicious packages do before sending what they take'],
])

// `was`: what the compared version's file named (null for none, undefined
// when not comparing); a new service raises the tag's severity. With `path`,
// a tag on one line opens the file there.
export function npmExfiltrationTag(found, was, path) {
  if (!found) return nothing
  return npmHostTags(found).map(([tag, services]) => {
    const at = opensAt(path, [...services.values()])
    return html`<span data-bundle-view-source=${at.path} data-bundle-view-line=${at.line}
      class=${`npm-exfiltration is-${npmHostSeverity(tag, services, was)}`} data-tooltip=${`${TAG_NOTES.get(tag)}: ${npmExfiltrationSaid(services, was)}`}>${tag}</span>`
  })
}
