// The commits that release a repository, for its Pulse: tagged commits that change no code, only
// package.json files (at least one), the lockfiles beside them and Markdown changelogs or
// changesets, as `npm version` and release tooling leave them.
import { type ChangesStore, type CommitChanges, repositoryChanges } from './repository-changes.ts'
import { githubGraphql } from './github-graphql.ts'
import { SHA, timeOf } from './github-values.ts'
import { type Connection, nextCursor } from './repository-history.ts'

// The tags read, a page a query, the latest commits' first, as many pages as
// TAG_PAGES; of the commits they name, as many as RELEASES_READ have their
// files read.
const TAG_PAGE = 100
const TAG_PAGES = 5
const RELEASES_READ = 200
// An annotated tag's target, its own target in turn, through as many as
// TAG_DEPTH annotated tags.
const TAG_DEPTH = 3
const RELEASE_LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'])
const RELEASE_CHANGELOG = /^(?:changelog|changes|history|news|releases?)(?:[._-][^/]*)?\.(?:md|markdown)$/iu
const CHANGESET = /(?:^|\/)\.changeset\/[^/]+\.md$/iu

const tagTarget = (depth: number): string => `target { __typename oid ... on Commit { committedDate }${depth > 0 ? ` ... on Tag { ${tagTarget(depth - 1)} }` : ''} }`
const TAGS_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    refs(refPrefix: "refs/tags/", first: ${TAG_PAGE}, after: $after, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ${tagTarget(TAG_DEPTH)} }
    }
  }
}`
type TagTarget = { __typename?: unknown; oid?: unknown; committedDate?: unknown; target?: TagTarget | null } | null | undefined
type TagsPage = { repository?: { refs?: Connection<{ target?: TagTarget }> | null } | null }

// The commit a tag names, through its annotated tags, and when it was
// committed; null for one naming no commit (a tree, a blob).
function taggedCommit(target: TagTarget, depth = TAG_DEPTH): { oid: string; at: number } | null {
  if (target?.__typename === 'Tag' && depth > 0) return taggedCommit(target.target, depth - 1)
  const at = timeOf(target?.committedDate)
  return target?.__typename === 'Commit' && typeof target.oid === 'string' && SHA.test(target.oid) && at !== null ? { oid: target.oid, at } : null
}

// The commits the repository's tags name committed since `since`, the
// latest first, as many pages of them as TAG_PAGES.
async function taggedCommits(fullName: string, token: string, since: number, fetchImpl: typeof fetch = globalThis.fetch): Promise<Set<string>> {
  const [owner, name] = fullName.split('/') as [string, string]
  const tagged = new Set<string>()
  let after: string | null = null
  for (let pages = 0; pages < TAG_PAGES; pages++) {
    const page = await githubGraphql(TAGS_QUERY, { owner, name, after }, token, fetchImpl) as TagsPage | null
    const refs = page?.repository?.refs
    const commits = (refs?.nodes ?? []).flatMap(node => taggedCommit(node?.target) ?? [])
    for (const commit of commits) if (commit.at >= since) tagged.add(commit.oid)
    after = nextCursor(refs?.pageInfo)
    if (after === null || commits.some(commit => commit.at < since)) break
  }
  return tagged
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

// Whether a path is one a release changes: a package.json, a lockfile beside
// one, or a changelog in Markdown.
const releaseFile = (path: string) => {
  const base = baseName(path)
  return base === 'package.json' || RELEASE_LOCKFILES.has(base) || RELEASE_CHANGELOG.test(base) || CHANGESET.test(path)
}

// Whether what a commit changes is a release's: a package.json at least, and
// nothing a release changes none of, a rename's both paths alike; one
// GitHub listed only some files of, not.
export function releaseChanges({ files, more }: CommitChanges): boolean {
  const paths = files.flatMap(([path, status, from]) => status === 'R' ? [path, from] : [path])
  return !more && paths.some(path => baseName(path) === 'package.json') && paths.every(releaseFile)
}

// The commits since `since` that release the repository, each's changes read as Replay reads
// them (`kept`), at most RELEASES_READ, sorted.
export async function releaseCommits(fullName: string, token: string, since: number, kept: ChangesStore, fetchImpl: typeof fetch = globalThis.fetch): Promise<string[]> {
  const tagged = [...await taggedCommits(fullName, token, since, fetchImpl)].slice(0, RELEASES_READ)
  const changes = await repositoryChanges(fullName, token, tagged, kept, fetchImpl)
  return tagged.filter(sha => { const read = changes.get(sha); return read ? releaseChanges(read) : false }).toSorted()
}
