// Set for a team that is not App and has reports: `findings`, its rows, and
// `appReports`, how many of its reports open in App mode alone.
export type TeamAppMetadata = { appMode: true; appFindings: number } | { appMode: false; appReports?: number; findings?: number }
// A team's reports, each switched to open on Confirmed or not (`confirmedDefault`), and its links.
type TeamWorkspace = readonly { filename: string; data: unknown; confirmedDefault?: boolean | undefined }[] & { links?: readonly (readonly string[])[] }
export function managedReportConfirmedDefaultOffered(filename: string, data: unknown): boolean
// A row of a workspace, as its findings view merges it: the IDs of the
// findings its triage speaks for, and of those its App findings'.
export interface FindingRow { ids: string[]; app: string[] }
export interface ManagedTeamView {
  app: TeamAppMetadata
  rows: Set<string> | null
  // By the workspace's index, whether each report opens as an App view on its own.
  opensAsApp: boolean[]
  conflicted(): boolean
  lens(): { drop: boolean; detail: boolean; upstream: boolean }
  findingRows(): FindingRow[]
}
export function managedTeamView(workspace: TeamWorkspace): ManagedTeamView
