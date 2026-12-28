// Scans' own bundle (ui/scan.js: `<deepview-scan-page>` and the local host's
// `<local-scan-page>`), kept out of view.js and client-managed.js until Scans
// opens. Both hosts load it here, so through one promise, and say themselves
// where it doesn't load.
import { lazyEntry } from './lazy-entry.js'

const scan = lazyEntry('./scan.js', { quiet: true })

export const loadScanPage = () => scan.load()
