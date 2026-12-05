import { html, nothing } from 'lit'
import { appMarkup } from './markup.js'
import { repoDirectory, reportRepoGithub } from '@preventive/report'
import { bundleCommitHash } from '../../common/bundle-commit.js'
import { bundleCommitTooltip, encodePath } from './bundle-origin-links.js'
import { bundleSourcePackageInfo } from './bundle-source-package.js'
import { moduleEcosystem } from './bundle-source-tree.js'
import { isOwnSourcePath } from '../../common/bundle-pkg-of.js'
import { GITHUB_ICON_SVG } from './icons.js'
import { sourcePackageIcon } from './source-file-icon.js'

function fileLink(github, directory, file, commit, pkg) {
  const path = [directory, file].filter(Boolean).join('/')
  const hash = bundleCommitHash(commit)
  return {
    href: `https://github.com/${github}/blob/${hash ?? 'HEAD'}/${encodePath(path)}`,
    github, path, commit: hash,
    package: typeof pkg?.name === 'string' && pkg.name ? { name: pkg.name, version: pkg.version, ecosystem: pkg.ecosystem } : null,
  }
}

// Where a bundle file sits on GitHub, and the package it ships in. Own source follows
// the bundle's stamp, falling back to `assigned` (where a managed bundle is stored); a
// dependency follows its own repository, never the application's. Best effort.
export function bundleFileGithub(details, path, assigned = null) {
  if (typeof path !== 'string') return null
  // An npm version's file, only where npm recorded both its repository and the
  // commit it was published from; a file its build wrote may not be in the repository.
  const npm = details?.npm?.manifest
  if (npm) {
    const commit = bundleCommitHash(npm.gitHead)
    return npm.github?.github && commit ? fileLink(npm.github.github, repoDirectory({ directory: npm.github.directory ?? '' }), path, commit, null) : null
  }
  const repository = details?.repository
  if (repository) return fileLink(repository.repo, repository.path, path, repository.commit, null)
  if (details?.kind !== 'stasis') return null
  const bundle = details.bundle
  let owner = null
  for (const [dir, info] of bundle?.modules ?? []) {
    const rel = dir === '.' ? path : path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : null
    if (rel !== null && Object.hasOwn(info.files, rel)) { owner = { dir, info, rel }; break }
  }
  if (!owner) return null
  const { dir, info, rel } = owner
  // The root module is own source whatever ecosystem it records; so is a workspace
  // package outside where dependencies install.
  const recorded = dir === '.' ? undefined : moduleEcosystem(dir, info, null) ?? (dir.split('/').includes('node_modules') ? 'npm' : undefined)
  const ecosystem = recorded !== undefined && isOwnSourcePath(path, dir) ? undefined : recorded
  if (ecosystem === undefined) {
    const stamped = reportRepoGithub(bundle)
    const stored = reportRepoGithub({ repo: { github: assigned?.github } })
    const github = stamped ?? stored
    if (!github) return null
    // A stored directory places only the stored repository's files.
    const directory = typeof bundle.repo?.directory === 'string' ? repoDirectory(bundle.repo)
      : stored?.toLowerCase() === github.toLowerCase() ? repoDirectory({ directory: assigned.directory }) : ''
    return fileLink(github, directory, path, stamped ? bundle.repo?.commit : undefined, null)
  }
  const pkg = bundleSourcePackageInfo({ name: info.name, ecosystem }, info, 0)
  if (!pkg.github) return null
  return fileLink(pkg.github, pkg.directory ?? '', rel, pkg.commit, pkg)
}

// A file head's GitHub link for bundleFileGithub's result, `commitInfo` (a managed
// bundle's) detailing the commit in its tooltip.
export function githubFileLink(github, commitInfo = null) {
  return html`<a class="bundle-code-github-link" href=${github.href} target="_blank" rel="noopener noreferrer" aria-label="Open on GitHub"
    data-tooltip=${github.path} data-tooltip-repo=${github.github} data-tooltip-commit=${github.commit ?? nothing}
    data-tooltip-commit-info=${bundleCommitTooltip(commitInfo, github.commit, github.github) ?? nothing}
    data-tooltip-package=${github.package?.name ?? nothing} data-tooltip-ecosystem=${github.package?.ecosystem ?? nothing}
    data-tooltip-version=${github.package?.version ?? nothing}
  >${appMarkup(GITHUB_ICON_SVG)}${github.package ? html`<span hidden data-tooltip-package-icon>${sourcePackageIcon(github.package.ecosystem)}</span>` : nothing}</a>`
}
