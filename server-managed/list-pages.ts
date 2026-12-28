// A repository's pull requests or issues a page at a time, the most recently
// updated first (repository-pulls.ts readList), each page's start read ahead of it.
import { GithubApiError, TOO_SLOW } from './github-errors.ts'
import { isId, timeOf } from './github-values.ts'
import { alone, inTurns } from './queue.ts'
import { type Connection, nextCursor } from './repository-history.ts'

type Page<Node> = Connection<Node> | null | undefined
export type AskPage<Node> = (after: string | null, first: number) => Promise<Page<Node>>
export type Updated = { number?: unknown; updatedAt?: unknown }

// A page of fewer than this GitHub is too slow for fails.
const HALVED_FROM = 10

// A page GitHub is too slow for is read in halves, ending where the whole would.
// Where it isn't reached it may as well be down: the half of one `unreached`,
// not reached either, fails.
async function inHalves<Node>(ask: AskPage<Node>, after: string | null, first: number, unreached = false): Promise<Page<Node>> {
  try { return await ask(after, first) } catch (err) {
    if (first < HALVED_FROM || !(err instanceof GithubApiError && TOO_SLOW.has(err.message))) throw err
    const down = err.message === 'github-unreachable'
    if (down && unreached) throw err
    const half = Math.ceil(first / 2)
    const top = await inHalves(ask, after, half, down)
    const cursor = nextCursor(top?.pageInfo)
    if (cursor === null) return top
    const rest = await inHalves(ask, cursor, first - half, down)
    return { ...rest, nodes: [...top?.nodes ?? [], ...rest?.nodes ?? []] }
  }
}

// A page being read, and the one after it, once where it starts is known: past
// the pull request or issue `number`, updated `at`.
interface Reading<Node> { page: Promise<Page<Node>>; next: { number: unknown; at: number; reading: Reading<Node> } | null }

// Whether a page goes as far as where the next starts. One updated between the
// two queries may take a place in it, and those it moves past its end are then on
// neither page.
const reaches = (nodes: (Updated | null)[], { number, at }: { number: unknown; at: number }) => (timeOf(nodes.at(-1)?.updatedAt) ?? at) < at
  || nodes.some(node => node?.number === number && timeOf(node?.updatedAt) === at)

// The pages from `after`, as many as `pages`, of `size` but the first, of `first`:
// what reading them one after another tells, each pull request or issue once.
// GitHub takes long on a page, so meanwhile `look` asks for its cursor alone and
// the next is read from there, as many as `parallel` at once, back to `until`.
export async function* listPages<Node extends Updated>(ask: AskPage<Node>, look: AskPage<Updated> | null, { after, pages, size, first, until, parallel }:
{ after: string | null; pages: number; size: number; first: number; until: number; parallel: number }): AsyncGenerator<{ nodes: (Node | null)[]; cursor: string | null }, void> {
  const inTurn = inTurns(parallel)
  const told = new Set<unknown>()
  // Those read ahead are of the `run` they began in, given up with it: no more
  // is asked for of them.
  let ahead = look, run = 0
  const read = (start: string | null, left: number, count = size): Reading<Node> => {
    const its = run
    const wanted: AskPage<Node> = (from, many) => its === run ? ask(from, many) : Promise.resolve(null)
    const reading: Reading<Node> = { page: alone(inTurn(() => inHalves(wanted, start, count))), next: null }
    if (left > 1 && count === size) void follow(reading, start, left - 1)
    return reading
  }
  async function follow(reading: Reading<Node>, start: string | null, left: number) {
    const its = run
    try {
      const seen = await ahead?.(start, size)
      const last = seen?.nodes?.at(-1)
      const [at, cursor] = [timeOf(last?.updatedAt), nextCursor(seen?.pageInfo)]
      if (its === run && cursor !== null && at !== null && at >= until) reading.next = { number: last!.number, at, reading: read(cursor, left) }
    } catch { ahead = null }
  }
  try {
    let reading = read(after, pages, first)
    for (let left = pages - 1; ; left--) {
      const page = await reading.page
      const nodes = page?.nodes ?? []
      const cursor = nextCursor(page?.pageInfo)
      yield { nodes: nodes.filter(node => !told.has(node?.number)), cursor }
      if (cursor === null || left === 0) return
      for (const node of nodes) if (isId(node?.number)) told.add(node.number)
      const next = reading.next && reaches(nodes, reading.next) ? reading.next.reading : null
      if (!next) run++
      reading = next ?? read(cursor, left)
    }
  } finally { run++ }
}
