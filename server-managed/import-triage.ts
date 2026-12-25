import { createHash } from 'node:crypto'
import type { ManagedDb } from './db-methods.ts'
import type { ManagedComment } from '../common/managed/comments.ts'
import type { TriageEntryPatch } from '../common/managed/triage.ts'
import { triageWireEntry } from './triage-response.ts'
import { annotationKey, reportScope } from './annotation-scope.ts'

export interface ImportTriageSnapshot {
  entry: TriageEntryPatch | null
  comments: ManagedComment[]
  version: string
}
export interface ImportTriageStore {
  // By finding ID, what the report's place holds for each (annotation-scope.ts).
  getImportTriage(reportId: string, ids: readonly string[]): Promise<Record<string, ImportTriageSnapshot>>
  importTriage(entries: [string, TriageEntryPatch | null][], expected: Record<string, string>, actor: { id: string; login: string }, reportId: string, now: number): Promise<boolean>
}

// Raw store methods share one transaction for comparison, triage, and comments.
export function importTriageMethods(store: Pick<ManagedDb, 'getReport' | 'listTriage' | 'listComments' | 'setTriageEntries' | 'createComment'>): ImportTriageStore {
  async function snapshot(scope: string, ids: readonly string[]) {
    const keys = ids.map(id => annotationKey(scope, id))
    const rows = new Map((await store.listTriage(keys)).map(row => [row.findingId, row]))
    const comments = await store.listComments(keys)
    return Object.fromEntries(ids.map(id => {
      const key = annotationKey(scope, id), row = rows.get(key)
      const entry = row ? triageWireEntry(row) : null
      const own = comments.filter(comment => comment.findingId === key).map(comment => ({ ...comment, findingId: id }))
      const version = createHash('sha256').update(JSON.stringify([entry, row?.updatedAt, own])).digest('hex')
      return [id, { entry, comments: own, version }]
    }))
  }
  return {
    async getImportTriage(reportId, ids) {
      const report = await store.getReport(reportId)
      return report ? snapshot(reportScope(report), ids) : {}
    },
    async importTriage(entries, expected, actor, reportId, now) {
      // A report deleted after the HTTP membership check must not leave newly
      // imported annotations behind. Check existence in the write transaction.
      const report = reportId ? await store.getReport(reportId) : null
      if (!report) return false
      const scope = reportScope(report)
      const current = await snapshot(scope, entries.map(([id]) => id))
      if (entries.some(([id]) => current[id]!.version !== expected[id])) return false
      const changes: [string, TriageEntryPatch | null][] = []
      for (const [id, value] of entries) {
        const { comment, ...entry } = value ?? {}
        changes.push([annotationKey(scope, id), Object.keys(entry).length > 0 ? entry : null])
        if (comment && !current[id]!.comments.some(existing => existing.body === comment)) {
          await store.createComment({ findingId: annotationKey(scope, id), body: comment, authorId: null, authorLogin: null,
            actor, createdAt: null, updatedAt: null, reportId }, now)
        }
      }
      await store.setTriageEntries(changes, actor.id, actor.login, now, reportId)
      return true
    },
  }
}
