// Scans' own bundle (ui/scan.js: `<deepview-scan-page>` and the local host's
// `<local-scan-page>`), kept out of view.js and client-managed.js until Scans
// opens. Both hosts load it here, so through one promise.
import { lazyEntry } from './lazy-entry.js'

const scan = lazyEntry('./scan.js')

export const loadScanPage = () => scan.load()
