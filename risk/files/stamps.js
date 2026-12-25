// Everything risk reads of one file, and its stamps: `{ name, severity }` tags
// a file list shows and sorts by.
import { READABILITY, npmFileReadability, npmLabelMark, npmLargeCode, npmReadabilityLabels, npmTaggedCategory } from './readability.js'
import { npmExfiltration, npmHostSeverity, npmHostTags, npmHosts } from './hosts.js'
import { npmInstallCommands } from './install-commands.js'
import { npmRunsCode, npmRunsCodeFlags } from './runs-code.js'

// Most severe first: red, orange, yellow, low, notice.
export const SEVERITIES = ['critical', 'high', 'moderate', 'low', 'notice']

// The readability labels a stamp tells beside the category.
const FLAGS = new Set(['controls', 'invisible', 'mixed-script', 'long'])
const severityOf = mark => mark === 'warn' ? 'high' : 'notice'

// Code kinds, host tags, size, obfuscation, control and invisible characters,
// look-alikes, long lines, and the category unless unremarkable (ASCII, UTF-8,
// a source map).
function npmStampsOf({ path, bytes, readability, runsCode, exfiltration, script }) {
  const category = npmTaggedCategory(readability)
  const listed = category !== 'ascii' && category !== 'map' && READABILITY.get(category).mark
  return [...npmRunsCodeFlags(runsCode),
    ...npmHostTags(exfiltration).map(([tag, services]) => ({ name: tag, severity: npmHostSeverity(tag, services) })),
    ...npmLargeCode(path, bytes, script) ? [{ name: 'Large', severity: 'notice' }] : [],
    ...readability.obfuscation ? [{ name: 'Obfuscated', severity: 'high' }] : [],
    ...npmReadabilityLabels(readability).filter(label => FLAGS.has(label))
      .map(label => ({ name: READABILITY.get(label).tag, severity: severityOf(npmLabelMark(readability, label)) })),
    ...listed ? [{ name: READABILITY.get(category).tag, severity: severityOf(listed) }] : []]
}

// `text` is null for a binary file; `script` means node runs it whatever its
// name, `shell` a shell (npm/files.js npmLoadedScripts, npmShelledScripts).
export function npmFileRisk(path, text, bytes, script = false, shell = false) {
  const readability = npmFileReadability(path, text, script)
  // Read once for both: what an install runs of the file.
  const commands = npmInstallCommands(path, text)
  const exfiltration = npmExfiltration(path, text, script || shell), runsCode = npmRunsCode(path, text, script, commands, shell)
  return { readability, runsCode, exfiltration, hosts: npmHosts(path, text, script, commands), stamps: npmStampsOf({ path, bytes, readability, runsCode, exfiltration, script }) }
}
