// A repository's pull requests or issues a page at a time, the most recently
// updated first (repository-pulls.ts readList).
import { GithubApiError, TOO_SLOW } from './github-errors.ts'
import { type Connection, nextCursor } from './repository-history.ts'

type Page<Node> = Connection<Node> | null | undefined
export type AskPage<Node> = (after: string | null, first: number) => Promise<Page<Node>>

// A page of fewer than this GitHub is too slow for fails.
const HALVED_FROM = 10

// A page GitHub is too slow for is read in halves, ending where the whole would.
export async function inHalves<Node>(ask: AskPage<Node>, after: string | null, first: number): Promise<Page<Node>> {
  try { return await ask(after, first) } catch (err) {
    if (first < HALVED_FROM || !(err instanceof GithubApiError && TOO_SLOW.has(err.message))) throw err
    const half = Math.ceil(first / 2)
    const top = await inHalves(ask, after, half)
    const cursor = nextCursor(top?.pageInfo)
    if (cursor === null) return top
    const rest = await inHalves(ask, cursor, first - half)
    return { ...rest, nodes: [...top?.nodes ?? [], ...rest?.nodes ?? []] }
  }
}
