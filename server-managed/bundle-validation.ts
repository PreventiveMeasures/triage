// Stasis bundle validation (rules in Stasis's doc/validate.md), the repository
// read with the reader's GitHub access.
import { type BundleValidation, type ValidationPlan, followingMoves, validateBundle, validateRepository } from '@exodus/stasis/validate'
import { createClient } from '@preventive/upstream/github.js'
import { upstreamGithub } from './github-errors.ts'
import { USER_AGENT } from './github-requests.ts'

export { type BundleValidation, type PlannedBundle, validationPlan } from '@exodus/stasis/validate'

// Kept with each validation; one made by other rules is made again.
export const BUNDLE_VALIDATION_READ = 3

type Options = { deadline?: number }

// The bundle `plan`'s dependencies alone, held to their registry, own code unverified for `reason`.
export const validateDependencies = (plan: ValidationPlan, reason: string, options: Options = {}): Promise<BundleValidation> =>
  validateBundle(plan, { reason }, options)

// Own code is held to git's blob ids of the commit's tree, the commit to the
// repository's history, dependencies to the lockfiles installing them; what
// can't be held is told in the report (`reason`, `lockfileError`), not thrown.
export function validateAtCommit(plan: ValidationPlan, { fullName, token, commit, directory }: { fullName: string; token: string; commit: string; directory: string },
  options: Options = {}): Promise<BundleValidation> {
  const client = createClient({ token, userAgent: USER_AGENT })
  const repository = followingMoves(client, fullName)
  return upstreamGithub(() => validateRepository(plan, { repository, commit, directory },
    { ...options, strict: false, listTree: paths => client.listRepoTree({ repo: repository.name(), sha: commit, paths }) }))
}
