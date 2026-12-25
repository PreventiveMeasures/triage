# Bundles

A bundle is a Stasis source bundle or a sourcemap that a team reviews in the bundle view.
Managers and admins upload bundles or build them on the server from a connected repository, and admins can scan every repository's lockfiles for risky npm packages, as a team's managers can scan that team's.
This page covers who may see and change bundles, what a build and a scan read from GitHub and npm, the limits users can hit, and what never leaves the server.
Connected repositories open in the same view; see [code-viewer.md](./code-viewer.md).

## Access

- Admins read and manage every bundle.
- Managers read and manage the bundles they own or reach through their teams.
- View and triage users need a visible bundle in a location their team can access.
- The `none` role has no bundle access.
- Ownership survives attaching the bundle to a repository.
- Adding a repository location needs bundle management access and access to the destination repository and directory.
- Changing visibility, detaching or deleting a bundle needs access to its current location, even for its owner.
- A team granted `/` sees the visible bundles in that repository.
  A team granted `/foo` sees bundles at `/foo` and `/foo/*`, but not at the root or `/foobar`.
  This applies to team catalogs, public workspace links, direct reads, advisories and manager activity.
- Hiding a bundle (Manage → Bundles) removes it from view and triage catalogs, direct reads and downloads, advisories and [public workspace links](./navigation.md#public-workspace-links).
  Managers and admins keep their access, and linked reports keep their publication state.
  Bundles are visible by default.
- A public workspace link reads only its own bundles, including both sides of a comparison.
- The browser keeps bundle metadata and contents in memory only, never in OPFS, IndexedDB or localStorage.
  A session or role change clears them.

## Uploads and locations

Managers and admins upload bundles on Manage → Bundles, or with `POST /api/admin/bundles` (same-origin, CSRF token, manager or admin role).
The body is the raw file, named by `X-Bundle-Filename`.
A Stasis bundle is either a `stasis.code.br` (Brotli-compressed JSON) or a `.stasis.tgz` (a gzipped tar of a `stasis.lock.json` and the files it attests).
Each can be named that alone or after a name and a dot, such as `app.stasis.tgz`, and a `.stasis.tgz` is recognised by that name, as Stasis recognises it.
A `.stasis.tgz` opens only where each file matches the digest its `stasis.lock.json` attests, the same check Stasis makes.
`X-Repo-Id` and a URL-encoded `X-Repo-Directory` set its location, and the uploader needs access to that location.
Without them, a Stasis bundle is attached to the connected repository its stamp names (case-insensitive), at the stamp's directory, if that is within the uploader's grants.
A `.stasis.tgz`'s stamp is the one its `stasis.lock.json` records.
Otherwise it stays unattached, and its manager can assign it later.
Identical bytes reuse the existing bundle and keep its stored location.

| Limit | Value | Error |
| --- | --- | --- |
| Upload size | 200 MiB by default; `MAX_BUNDLE_BYTES` sets it, up to 1 GiB | `413 too-large` |
| Decoded size (a `.stasis.tgz`'s tar) | 512 MiB | metadata `422` |

A bundle that cannot be parsed, or decodes past the limit, can still be downloaded as uploaded.
For Vercel's request-size limits and chunked uploads, see [VERCEL.md](../server-managed/VERCEL.md).

### Deleting a bundle

Before deleting a bundle, Manage → Bundles asks `GET /api/admin/bundles/:id/usage` which reports use it, and the confirmation names them.
A report uses a bundle when it is linked to it, so its findings show the bundle's code, or when its `bundleHashes` declared the bundle without the link.
Only the declared hash the report was linked by is kept, or its first one when it is unlinked, so the report's other `bundleHashes` entries are not counted.
Reports the deleting user can't read are counted but not named.
If the check fails, nothing is deleted.
Deleted, the bundle leaves those reports' findings without its code, until the same bytes are uploaded again and the reports link to them.

## Creating a bundle from a repository

**Manage** → **Bundles** → **Create** builds a Stasis bundle on the server.
The user picks a connected repository, a branch, tag or commit, and entry-point files from any of its directories.
The revision list suggests up to 100 branches and tags, and accepts any other name typed in.

- Supported projects are JavaScript/TypeScript with a pnpm, Yarn 1 or npm lockfile, and Solidity with Soldeer.
- All entry points must be in one language, at most 100 of them.
- Node.js and Browser builds use the export conditions chosen.
  Metro builds for iOS and Android and requires the `react-native` condition.
- The build runs from the nearest directory, at or above the entry points' common parent, that holds a `package.json` (or `foundry.toml`, `soldeer.toml` or `soldeer.lock`).
- The build never runs repository code or install scripts.
- The commit is held to the repository's own history: one in the history of none of its branches or tags, such as a fork's that GitHub serves through the repository's name too, fails the build (`422 commit-not-own`).
  A commit picked by its branch names that branch to Stasis, which asks it first: GitHub's compare tells whether it holds the commit, without listing the repository's tags and branches or comparing up to 100 of them, so a branch past those 100 is found too.
  One the commit isn't in tells nothing, and the commit is looked for as without it.
  The tree it lays out is read, not run, so it is for no Node: `engineStrict` takes any `engines.node`, whatever Node the server runs.
- Stasis detects TypeScript, and generates the Prisma Clients the entry points reach unless `stasis.config.json` sets `generatePrisma: false`.
  Generating one needs Stasis's optional `@prisma/client-generator-ts` peer, which this server doesn't install, so an import of a generated client fails the build, saying why.
- A build is held to the `stasis.lock.json` at the bundle's root, where there is one, as `stasis bundle` holds it.
  One that disagrees with the build, or `lock: "frozen"` in `stasis.config.json` without one, fails it (`422 stasis-lock`).
- A build is a `stasis.code.br`, unless the `stasis.config.json` it is built from sets `format: "tgz"`, or names a `bundleFile` ending in `.stasis.tgz`: then it is a `.stasis.tgz`, named `….stasis.tgz`, as `stasis github-bundle` writes it.
  Any other `format` fails the build (`422 config-invalid`).

### Entries in `stasis.config.json`

A directory whose `stasis.config.json` lists `entries` suggests those, and selects them by default, instead of the entry points its `package.json` or Solidity layout would suggest.
They are built as `stasis bundle` builds them:

- An entry point is listed when the nearest `stasis.config.json` at or above it that lists it in `entries` does.
  One may be in what the lockfile installs, such as a package's file in `node_modules`, which the repository doesn't hold: Stasis builds it from the tree it lays out.
- An entry may be a glob pattern, such as `src/*.ts`: it lists the files it matches from the file's directory in its place, none in `node_modules` and none whose name a `*` would have to start with a `.`, as Stasis matches them.
  Only `*` is matched here, within one name: a pattern holding `**`, or other glob syntax beside a `*` (`src/*.{js,ts}`), lists none, and one with other syntax but no `*` (`app/[id].ts`) lists the path it is.
  Suggestions read at most 20 directories for patterns, the file's own among them.
  A file a pattern matches that another entry also names fails the build (`422 config-invalid`), as Stasis refuses it.
- Listed entry points are built from that file's directory, where Stasis builds each with its options there (see Stasis's [github-bundle Entries](https://github.com/PreventiveMeasures/stasis/blob/main/doc/github-bundle.md#entries)).
  They take no conditions, so the conditions chooser is hidden while only they are selected (`422 config-conditions` if a request gives some).
- Listed entry points are never combined with others, or with another file's (`422 config-mixed`).
- An entry setting an option that runs a program (`babel`, `metro-resolver`, `cargo`, `cargo-target`) fails the build (`422 config-runs-code`).
  `stasis bundle` takes these only with the same flag given as consent; a server build has none to give.
- The `lockfiles` it names are the ones laid out, a Solidity project's included.
- Its `allowedPaths`, `disallowedPaths`, `allowedModules` and `disallowedModules`, the file's or an entry's, hold the bundle: one holding a path or package they refuse fails (`422 config-policy`).
  Its `excludeModules` leaves the packages it names out, as if they weren't installed: an entry point in one fails the same way, as does a build whose only unresolved imports are of them.
- A `stasis.config.json` whose entries can't be read, whose options Stasis refuses, or whose `lockfiles` it can't lay out, fails the build (`422 config-invalid`).

A repository opens at its default branch's root, unless the root has no `stasis.config.json` and the [dependency review](./dependency-review.md#stasis-entries) settings name exactly one, whether the review is on or off.
Then it opens at that file's directory, as if browsed to from the root, with the path above it to go back up.
That happens only when that directory still holds the file at the head, and the reader's grants reach all of it.

Creating a bundle requires:

- the manager or admin role, a same-origin request and a valid CSRF token;
- live GitHub read access to the repository (see [Repository access](#repository-access));
- a team grant that covers the project root the build actually used, which can sit above the selected files when a workspace lockfile installs them (`403 build-scope`).

After the build, the server checks access and the repository's identity again (`409 repository-changed`), then stores the bundle.
If the bytes match an existing bundle, it reuses that one.

## What a build reads

- From GitHub: the repository tree and files at the selected commit, with the credential the access check chose: usually the user's own token for a public repository, and the repository App's installation token for a private one.
- From npm: the lockfile's packages, their version documents and tarballs.
- The build runs in a worker that receives no server credential except the [npm tokens](npm-viewer.md#npm-tokens) (`NPM_TOKEN`, `*_NPM_TOKEN` and `NPM_TOKEN_*`), which npm needs for private scoped packages.
  Its env holds those and `VERCEL_ENV` alone: on Vercel, Stasis parses without oxc-parser's raw transfer, whose 6 GiB buffer a Vercel function can't reserve.
- Build logs (`managed-bundle-build:` records) never include credentials or upstream response bodies, and the API returns only an error code.
- They record the build worker's memory at each stage and every 5 seconds (the process's resident set, the worker's heap and its ArrayBuffers), the directory Stasis builds from, each tree it downloads of the repository (the whole repository's or a directory's) and its size, and the Node build (V8 version, pointer compression, sandbox); none of it reaches the API's answer.
- Off Vercel, what builds and audits download is kept in upstream's disk cache, `$XDG_CACHE_HOME/PreventiveMeasures` (or `~/.cache/PreventiveMeasures`), except repository advisory listings and which npm packages are public: those are kept in the database everywhere, shared by bundles, the Risk page, and `/npm` pages.
  On Vercel, builds keep the npm tarballs and version documents they download in the function instance's temporary directory, for the builds after them in that instance: up to 512 MiB, emptied when found past that or when the disk (500 MB there) is nearly full. Audits keep nothing on disk.

## Build limits

| Limit | Value | Error |
| --- | --- | --- |
| Concurrent builds | 2 per deployment, across all instances that share the managed database; 1 per server process; 1 per user | `429 build-busy` |
| [Dependency review](./dependency-review.md#stasis-entries)'s builds of what a `stasis.config.json` reaches, and [scheduled scans](#scheduled-scans)' builds | Share those limits as one user: at most 1 per deployment, and none while a bundle is being created in the same process | A running one in the same process stops for a bundle's build, freeing its place, and starts again later; one in another server instance can't be stopped |
| Build time | 3 minutes, including the wait for a build slot | `504 build-timeout` |
| Worker memory | The memory the server process may use (its container's limit, else the machine's) less 512 MiB for the server and the worker's file bytes and output, at least 512 MiB of heap: 3.5 GiB on a 4 GiB function | `413 build-memory` |
| Output | 512 MiB of JSON before compression, and the upload size limit after it | `413 too-large` |

Other failures are `422 build-lockfile` (no lockfile, or more than one could install the project), `422 github-rate-limited` and `422 github-build-failed`.
Closing the page cancels the build.

## Repository access

The repository pickers (bundle creation and the code viewer) list the active repositories the caller's teams have a grant for, or all of them for an admin.
Every read of a repository must pass both gates, each time:

1. Managed access: the caller is an admin, or a team member (view role or above) whose team has a grant for the repository, and the read is within that grant's paths.
2. GitHub access: the caller has GitHub read permission on the repository, or GitHub currently reports it as public.

- Public visibility is confirmed with GitHub, never inferred from stored flags; internal repositories need the user's permission.
- Admin status does not bypass the GitHub gate.
- Private repositories are read with the repository App, but the App's installation access alone never grants a user anything.
- Non-admins see only their teams' granted directories and the parent directories needed to reach them.
- Both gates are checked again after the source is read.
- Upload and link pickers do not grant source browsing.
- When the App's installation access is stale, reads fall back to anonymous access only after GitHub confirms the repository is public.
- Roles, teams and grants are checked on every request.
  GitHub's answer that grants access is kept for 5 minutes per user token and repository; `MANAGED_REPOSITORY_ACCESS_CACHE_MS` sets this, up to an hour, and `0` asks GitHub every time.
  A refusal is never kept, and once GitHub rejects a token with `401`, nothing kept for it is used.
- GitHub lists at most 1,000 entries per directory, and the page says when a listing hits that limit.

## Scheduled scans

Manage → Scans has a **Schedules** tab for managers and admins.
A schedule builds committed `stasis.lock.json` files into bundles on a cadence and scans each build.

> [!NOTE]
> Scans aren't connected to a scan service yet.
> A run builds and keeps each bundle, and records its scans as not sent.
> [Runs](#runs) describes what a run does.

### What a schedule holds

A schedule has:

- **Name**: up to 100 characters.
- **Cadence**: daily, or weekly on a chosen weekday, at a whole hour in UTC.
  The editor shows the next run in the reader's own time zone.
- **Only when changed**: skips a lockfile while its default branch head is still the commit it was last built at.
- **Active**: a paused schedule keeps its settings but has no next run.
  Resuming it counts the next run from that moment.
- **Lockfiles**: 1 to 100 `stasis.lock.json` files in connected repositories.
  Each is built from its directory, as `stasis github-bundle` builds that directory, at its repository's default branch head.
- **Scans**: 1 to 8 scans, none repeated, set up with the same controls Scans uses to start one:
  - Code: Generic, Security or Correctness, each with its model, effort and depth; or Advanced, with up to 16 regimes and an app model.
  - Dependency alerts.
  - Agentic: up to 10 prompts of at most 4,000 characters each. Blank prompts are dropped, and at least one must be left.

  Reports isn't offered, because it reads saved reports or scan results rather than a bundle.
  A schedule's scan has no scope and leaves no files out: it scans the whole build (for Code, its code files).
  It is never Offline.

The server checks models and efforts against the scan model catalogue (`/api/admin/scan/models`).

The **Lockfiles** list holds each `stasis.lock.json` at each repository's default branch head that sits in a directory the reader's grants reach.
It also says whether a `stasis.config.json` sits beside each one.
The default branch head is the one the repository's pages read.
Its file tree is kept per commit and shared with the repository's other reads of that commit, such as the code viewer and dependency review settings.
The list leaves out:

- a lockfile inside a `node_modules` directory;
- a path with an empty, `.` or `..` part.

Up to 4 repositories are listed at once.
A lockfile already chosen that the listing no longer holds stays chosen, marked, until it is cleared.

### Access

- A schedule belongs to the user who created it, and only its owner can change it.
  An admin sees every schedule and can pause, resume or delete any of them; a manager sees only their own.
- Saving checks each lockfile against the owner's grants at that moment:
  - `404 no-repository` when the repository isn't connected or none of the owner's non-hidden teams has a grant for it;
  - `403 target-scope` when the lockfile's directory is outside those grants.

  Admins may choose any lockfile in a connected repository.
- A schedule is listed as its reader can read it now.
  A lockfile in a repository that has been disconnected, or in a directory the reader's grants no longer reach (including through a team that has been hidden), isn't shown but is counted (`hiddenTargets`).
  When its owner saves the schedule again, the lockfiles they can no longer read are dropped, and the editor says so first.
- Deleting a repository deletes its lockfiles from every schedule, and deleting a user deletes their schedules.
- Listing lockfiles needs the reader's own GitHub token (`403 github-token-required`), and access is checked again after GitHub answers, as for every repository read.

### Endpoints

| Request | Who | Answer |
| --- | --- | --- |
| `GET /api/admin/scan-schedules` | manager, admin | `{ schedules }` |
| `POST /api/admin/scan-schedules` | manager, admin | `201`: the schedule created |
| `PATCH /api/admin/scan-schedules/<id>` | its owner | the schedule, replaced whole |
| `PATCH /api/admin/scan-schedules/<id>` with `{ enabled }` alone | its owner, an admin | the schedule, paused or resumed |
| `DELETE /api/admin/scan-schedules/<id>` | its owner, an admin | `{ ok: true }` |
| `GET /api/admin/scan-schedules/lockfiles?repoId=` | manager, admin | `{ repoId, head, lockfiles: [{ path, configured }], cut }` |

- Changes need a same-origin request and a valid CSRF token.
- A body is at most 1 MiB.
- A malformed schedule is refused with `400` and one of `bad-schedule`, `bad-name`, `bad-cadence`, `bad-targets` or `bad-scans` (common/managed/scan-schedule.ts), naming the first part that's wrong.
- Someone else's schedule answers `404 no-schedule` to a manager, and `403 not-owner` to an admin changing it.

### Runs

A schedule is due at its `nextRunAt`.
Whichever server instance looks first queues each of its lockfiles for that run and moves `nextRunAt` to the cadence's next slot, in one transaction, so a run is queued once.
`lastRunAt` is when it was queued.
A slot missed while no server looked is run once, not once per slot missed.

Servers look for due schedules:

- on Vercel, with the hourly cron `GET /api/cron/scan-schedules` ([vercel.managed.json](../vercel.managed.json)), and behind ordinary requests, at most every 5 minutes per function instance;
- on a persistent server, every 5 minutes.

The cron is authorized as `/api/reap` is, with `Authorization: Bearer <CRON_SECRET>`.
It answers `{ ok, queued, built, unchanged, skipped, failed, more, ms }` for what this request ran.

Queued lockfiles are built one at a time.
Each is taken by one runner until it finishes, so instances never build the same lockfile twice.
If a runner stops without finishing a lockfile, another takes it 8 minutes later.
After 3 such tries, the lockfile fails with `gave-up`.
On Vercel, a runner starts a build only while one can still finish within 270 seconds.
Lockfiles left queued are taken a minute later: behind the next request or at the next cron on Vercel, by the timer on a persistent server.

A lockfile's build is a background build that shares the [build limits](#build-limits) of a dependency review's.
A build requested from the app stops it, and it waits in the queue for a later runner; waiting this way doesn't count as a try.
For each lockfile, the runner:

1. Checks its owner's access as saving does: they must still be a manager or admin, and the lockfile's directory must be within their grants (`owner-role`, `no-repository`, `target-scope`).
2. Reads the default branch head with the owner's own GitHub token (`github-token-required` without one).
   With **Only when changed**, a lockfile whose head is the commit it was last built at is `unchanged` and not built.
3. Reads the `stasis.config.json` beside the lockfile and builds the entries it lists, as [Creating a bundle from a repository](#creating-a-bundle-from-a-repository) builds them, at that head.
   It skips the lockfile if it is gone (`no-lockfile`) or no config there lists entries (`no-entries`).
   It fails if the lockfile's directory holds 1,000 items or more, which GitHub may not list in full (`directory-too-large`).
   It fails without building any of them if the config lists more than 100 entries, or its patterns span more than 20 directories (`too-many-entries`), or if it has a pattern a server build doesn't expand, such as one with `**` (`config-patterns`).
4. Checks the owner's GitHub access and grants again, then keeps the bundle as theirs (`provenance: build`).
   An identical bundle already kept is reused, or the lockfile skipped (`bundle-conflict`) if the owner can't read it.
5. Records the scans as not sent (`scanStatus: unsupported`): submitting them to a scan service is the one part not built yet.

Each lockfile's result is kept with the schedule: `queued`, `running`, `built`, `unchanged`, `skipped` or `failed`, with the commit read, an error code, and the scan status.
A build's own failure keeps its code, such as `build-timeout` or `build-memory`.
The list shows the last run's counts, and each lockfile's result in a tooltip.
Saving a schedule keeps the results of the lockfiles it keeps.

## Repository risk scan

Admins open the scan from Manage's **Risk** tab, which opens on choosing a team, one click from a team's scan or every repository's.
It reads the npm, pnpm and Yarn lockfiles of every active repository at its default branch's head, and can be limited to one team or one repository.
It reads `package-lock.json` and `npm-shrinkwrap.json` of `lockfileVersion` 1 to 3, pnpm 9 to 12's `pnpm-lock.yaml`, and Yarn 1's and Yarn 4's `yarn.lock`.
npm 6's (`lockfileVersion: 1`) and Yarn 4's are read for their packages only: [Stasis](#stasis) and dependency reviews don't read them.
Yarn 4's is read with the root `package.json`'s `resolutions` and the catalogs of the `.yarnrc.yml` beside it; a lockfile whose `catalog:` ranges its `.yarnrc.yml` doesn't name shows why it couldn't be read.
It leaves out repositories GitHub has archived, reading nothing past their metadata, and says how many in the Repositories count's tooltip.
Each scope has its own page: `/manage/risk/all`, `/manage/risk/team/:team` and `/manage/risk/repository/:repoId`, and `/manage/risk/team` and `/manage/risk/repository` to choose one.
A team's own **Risk** tab, `/team/:team/risk`, is the same scan of that team, shown to its managers and admins.
It has no scope to choose, takes the team page's width, and starts the scan as it opens.
A manager can scan only a team they belong to that isn't hidden, and only from that tab.
For a team, it reads only the lockfiles in the team's directories and the directories above them, since a workspace's root lockfile installs their packages too.
It reads with the reader's own GitHub access through the same gates as browsing, and checks them again before it shows each repository.
Closing the page, going back or forward to another scope's page, leaving the response idle for 5 minutes, or the reader losing the access that let them scan, stops the scan.

What a scan told of each repository once it read it whole is kept for the reader who scanned it, for a week, but its Dependabot alerts.
A scan shows that first, as soon as it starts: the packages, their risks as kept, the advisories, the Stasis configurations and the workflows, with **Shown as scanned 3 hours ago; reading 12 repositories again…** until it has read each one again, which replaces what was kept of it.
One told again just as it was kept within the last day is left as kept.
A lockfile unchanged since is neither read nor sent again.
What was kept of a repository is shown only while the reader may still scan its scope, it is still in it, and their own GitHub access to it is checked first, as browsing checks it (a check kept for 5 minutes, so the scan's own read asks none again); a repository that fails that check shows nothing kept, and one that fails as the scan reads it, or that GitHub has archived, is no longer shown or kept.
A repository renamed, or a team whose directories in it changed, has nothing kept shown until it is read again.
Its progress counts only what this scan read.
Repositories are read 12 at a time, each shown as soon as it is read; its npm advisories and its Dependabot alerts follow as each is had, so npm or GitHub slow over one repository holds up no other.
On Vercel, a request stops after 270 seconds and the page continues it at once, for up to 100 parts.
npm's downloads API answers about 40 lookups a minute, so a large scan goes at npm's pace.

Packages are assessed in this order:

1. Those with no result kept: first those a [Stasis](#stasis) build installs, then those more than devDependencies need, then those only devDependencies need.
2. Those whose result is over an hour old and whose package npm says has changed since, in the same order.

Meanwhile npm is asked about every other package whose result is over an hour old, 48 at a time, only whether its document has changed.
One that hasn't is assessed again at once from what is kept of it, without reading its document or files again.
Where npm fails to answer five times, or a package's download counts are to be asked again one by one, it is assessed as in step 2.

A version a Stasis build installs goes first wherever it is locked, even when a later repository's build is the one that installs it.
A Stasis build still to be made isn't waited for: the packages it is to install keep their place as Prod or Dev until it is made.
The scan looks again every 30 seconds at what Stasis has made, without asking GitHub or for a build, and the packages a build made since installs go first among those still waiting, in a later part of the scan too.

### What it reports

- Each package's risk score out of 100 and its findings, assessed as the [npm viewer](./npm-viewer.md) assesses a version.
- Malware: OSV's malicious-package records (`MAL-…`), GitHub's CWE-506, or an advisory whose title names malware.
  Malware is critical and shows in every view.
- A package npm took down, or a missing version that a malware advisory names, reported as malware.
  Any other missing version shows as not on npm.
- A mirror's copy whose integrity differs from npm's (`integrity-mismatch`), flagged critical.
- Packages that only devDependencies need, tagged `dev` and filterable, as npm and pnpm lockfiles say, and Yarn 4's workspaces' `package.json` files (Yarn 1 lockfiles do not).
- An **Advisories** tab with npm's registry advisories for each lockfile, as `npm audit` reports them, merged with the repository's Dependabot alerts.
  It also has the advisories the packages' own GitHub repositories publish, as last known, never waiting on GitHub.
  A package's repository is the one its version's document names, known once the version has been assessed; a repository listing not known yet counts as none.
  Listings older than 90 minutes, or not known yet, are fetched in the background, alongside the package assessments: a lockfile whose repositories weren't all known is checked again as soon as GitHub answers, and its advisories update where they changed. Where some of its packages' repositories aren't known until those packages are assessed, it's checked once more at the end of the scan. On Vercel, where a scan runs in parts, a check still pending when a part ends is carried to the next part.
  Up to 4 lockfiles are audited at once, and up to 4 have their repositories' advisories looked up at once, separately, so a lookup never holds up another lockfile's audit.
- The advisories of what [Stasis](#stasis) builds reach of other ecosystems: Cargo's crates, Composer's, Soldeer's and GitHub's packages, audited as a [bundle's](#bundle-advisories) are.
  Their repositories' listings are read as last known too: where some weren't fresh, a build's are checked again, waiting on GitHub, up to twice, and update where they changed, carried to a scan's next part as a lockfile's are.
- An advisory whose only impact is denial of service is tagged **DoS**, its tooltip saying whether a report or the advisory itself says so.
  A **DoS** switch beside **Dismissed**, on by default, hides them while off; it shows, with how many, only where it would hide some of the kind shown that **Dismissed** isn't hiding already.
  Whether one is: as the [reports](#reports) on it say, else as its advisory's `dosOnly` says, as upstream gives it, of npm's, other ecosystems' and actions' advisories alike.
- A lockfile whose npm advisories couldn't be had within 30 seconds, or that npm's registry or OSV refused, is named above the advisories, with why in its tooltip: timed out, which service answered which HTTP status, a lost connection, or what was wrong with an answer, never the answer's text.
  A `stasis.config.json` whose build's advisories of other ecosystems couldn't be had is named alike.
  The failure is kept for 10 minutes, so scans in that time show it again without asking.
- A lockfile that cannot be read (`lockfile-unreadable`), except test fixtures and examples, which are skipped silently.
- A repository GitHub could not be reached for (`github-unreachable`), with what failed but never GitHub's text.

Packages from git, files, or tarballs without an integrity are listed but not assessed.
A package from another host is assessed as npm's package only when its lockfile integrity is npm's.

An npm, pnpm or Yarn lockfile in a package's or advisory's **Used in** opens what depends on that version there, read at the commit scanned, its link on GitHub an arrow beside it.
It draws the part of the lockfile its kind is about, named in its caption:

- **Prod**: the chains an install without devDependencies takes, through neither a dependency only a project's or workspace's devDependencies ask for nor a package only they reach.
  A Yarn 4 lockfile tells only its project's own devDependencies apart, as only that `package.json` is read; a Yarn 1 lockfile of workspaces tells none.
- A [Stasis](#stasis) kind, such as **Runtime** or **Build**: the chains through the versions that kind's builds install from that lockfile, from the workspaces of their `stasis.config.json` files, else from any.
  Where those builds install none of the versions from that lockfile, as where their configuration names a lockfile the scan didn't read, the chains are those through any version that kind installs.

Where that part leads to no copy, such as malware only devDependencies need on Prod, all of its chains are drawn, with a note saying why.
**All** and **Dev** draw all of them.

### Stasis

Where a repository has `stasis.config.json` files at the commit read, in the team's directories or above them, the scan has each built as its [dependency review](./dependency-review.md) builds one.
It uses the same build worker and the same cache, so a configuration built for one is ready for the other.
The progress shows a **Stasis** metric, the builds made out of all of them, and its details a **Stasis** tab before Lockfiles and Workflows.
That tab lists each configuration with how many npm packages its build installs, `Building…`, or why the build failed.
A failed build counts as a file that couldn't be read.
A build takes minutes and the scan doesn't wait for it: the page asks for builds still to be made every 30 seconds while it is open, as a dependency review's page does, and a build no page asks for again is given up after 2 minutes.
A build is made with the admin's own GitHub token, after any a dependency review asked for.

While a configuration's build at the commit read is still to be made, the scan uses the last build made of it on that branch, where there is one: its line says `Building…` with how many packages that build installs and its commit, and the Stasis metric still counts it as to be made.
A dependency review never does: it holds to the build of its own commit.

The packages and advisories then have a **Stasis** kind before Prod and Dev: the versions a build installs.
The kind picked on Advisories or Packages is kept when switching between them, except where the other has no such kind (Actions on Packages); until one is picked, Advisories shows Prod and Packages All.
Malware and a mirror's copy that differs from npm's show in it too, as in every kind.

A build also tells what it reaches of other ecosystems than npm's, as `stasis audit` counts a package: a Rust project's crates, a Solidity project's Soldeer and Foundry dependencies, Composer's packages.
Packages and the Stasis tab's counts stay npm's alone, but the Advisories tab lists those packages' advisories, asked as a [bundle's](#bundle-advisories) are, as soon as the build is made, and again each time the page asks for builds still to be made:

- Each is linked where it is published (crates.io, Packagist, Soldeer, GitHub) and tagged so, and used in its `stasis.config.json`, linked on GitHub.
- It is of **All** and of the Stasis kinds whose consumers reach it (a crate a build step alone reaches is of **Build**), never of Prod or Dev, which are a lockfile's installs; malware is of every kind, as npm's is.
  The Advisories metric counts them apart (`non-npm`), as neither production's nor dev-only.
- Dependabot's alerts and reports aren't joined with them: the scan reads only npm's alerts, and reports name npm packages.
- A build made before builds told these packages tells none: each configuration is built once more, with them.

### Reports

The scan reads the reports of the repositories it lists, those visible to teams but links files, each as the reader may see it, as soon as it lists them, and says so above the advisories while it does, or why it couldn't.
On the Advisories tab, they tell what they found of an advisory where it is used:

- A report is on its repository and directory; a finding or a `dependencies` row is where its own `repo` stamp says, as for [findings linked on one advisory](./reports.md#deduplication-reports).
  A directory's lockfiles are those a `stasis.config.json` there names, else the nearest at or above it, else those under it.
- An advisory is the one of its GHSA, its `id` or one of its aliases, in any case, of its npm package where the report names one.
- A finding on the advisory (its own `advisory`), or the finding a `dependencies` row on it names (`finding`), proves it reached there, on every kind: its report's mark after the place, the one the sidebar shows by the report, opens the finding in place, as the board's kanban view opens a card; its tooltip gives the finding's id, severity, title, report and file.
- On Stasis's kinds alone, a row that says it isn't reached (`reachable: false`), triggered (`triggerable: false`) or of consequence (`significant: false`) crosses the place out, as a dismissed Dependabot alert does.
  Its tooltip says which, the report, and the row's `title`, `severity`, `description` and `verdict`.
  Only Stasis builds' bundles are analyzed, not the repository's code, so other kinds leave verdicts out.
- A finding there overrules any verdict; otherwise the latest report's row decides, so a later one telling the advisory reached clears an earlier one's verdict.
- A cell of several places counts those ruled out and those with findings after those dismissed.
- A finding or `dependencies` row on an advisory where it is used may say it is of denial of service alone (`dosOnly`), on every kind: one saying `dosOnly: false` decides, else one saying `true`; where none says, the advisory's own `dosOnly` does.

A report's `dependencies` rows are `{ advisory, finding?, reachable, triggerable, significant, verdict, dosOnly?, severity?, title?, description?, repo? }`, `advisory` in either shape a finding gives one; a finding's own `dosOnly` is read alike.
A reader without dependency access is sent none, and a row names a finding only where the reader is sent that finding.

### What it sends upstream

- npm's registry: each lockfile's npm and mirror packages in one advisories request, version documents, and the downloads API.
- OSV: public packages only.
  A package, scoped or not, counts as public only when npm answers for it anonymously; that answer is kept for a month.
- A private package's name is never sent to OSV or Socket.
- Download counts are kept only for packages the downloads API counts, so a private package's zero is never stored with public counts.
- GitHub: the repository, its lockfiles, its tree to find `stasis.config.json` files, and its Dependabot alerts.
- GitHub, with the admin's own token: the published advisories of the public repositories the lockfiles' packages name.
- OSV, and GitHub with the admin's own token: what Stasis builds reach of other ecosystems, as a [bundle's advisories](#bundle-advisories) ask of each, git and unknown-source crates and Composer dev versions never sent.
- GitHub's advisory database (`raw.githubusercontent.com`): the public record of a GHSA that OSV groups with another, to tell which CVEs are its own and which belong to the related advisory.

Lockfile listings and packages, and the lockfiles each `stasis.config.json` names, private repositories' included, are kept in the database for a day and shown only after the reader's access is checked; what a reader's last scan told of a repository is kept for that reader for a week, compressed, and shown as described above.
Package risk results are kept indefinitely; one older than an hour shows as stale until it is assessed again.
What npm said of a public package (its deprecations and its document's ETag) is kept for a month after npm was last asked, so that npm need only say whether the package changed.
A lockfile's npm advisories are kept for an hour, as are a build's of other ecosystems, by the packages asked of, once all their repositories' listings were fresh; repositories' advisory listings are kept indefinitely and shared with bundle audits.
Dependabot alerts are never kept.

### Dependabot alerts

The scan reads each repository's npm Dependabot alerts, open or dismissed, up to 2,000 per repository; fixed alerts are skipped.

- Alerts are read with the App's installation token, never the admin's own token.
- The App needs **Dependabot alerts: read**.
- The scan uses the installation GitHub says covers the repository now, not the one stored.
- The admin's sign-in must be verified, and GitHub must let them see the alerts.
  Admin or write permission on the repository is enough (maintain counts as write).
  Otherwise, as for the security manager role, or a custom or organization role that grants it, the scan asks GitHub with the admin's own sign-in token for one alert, and goes on only if GitHub lists them.
  That answer is never shown or kept.
- That access is checked again, with a fresh GitHub request, just before the alerts are shown.

When alerts cannot be read, the scan goes on and says why:

| Code | Reason |
| --- | --- |
| `dependabot-not-installed` | The App is not installed on the repository. |
| `dependabot-unverified` | The admin's sign-in is not verified. |
| `dependabot-forbidden` | The admin's permission does not let them see the alerts. |
| `dependabot-app-permission` | The installation may not read the alerts. |
| `dependabot-disabled` | The repository has Dependabot alerts turned off. |

## Commit details and tags

Bundle catalogs show the commit a bundle was built from, with its subject, author, date and tags.
Only the commit message's first paragraph is sent to clients.
Catalog access to the bundle is the only gate.
Missing details are read after the catalog responds, with the viewer's own GitHub access, so a later catalog shows them.
Tags are those the bundle creation page and the code viewer last read.

## Reading a bundle

| Endpoint | Returns |
| --- | --- |
| `GET /api/bundles/:id/metadata` | File inventory, sizes and hashes, lines of code, packages, imports and entry points, without source bodies |
| `GET /api/bundles/:id/contents` | The sourcemap or Stasis JSON; a `.stasis.tgz`'s, made from it once and kept with its metadata |
| `GET /api/bundles/:id/download` | The uploaded filename and bytes; Stasis bundles stay `.br` or `.tgz` |

Metadata and contents are always `Content-Encoding: br`, with no negotiation, support HEAD, and send `Cache-Control: private, no-store`.

The Code and Compare tabs pretty-print JavaScript, TypeScript, JSX and CSS files of up to 4 MiB on the server.
The server checks that the output differs from the source only in layout.
An import's empty braces after its default (`import a, {} from "m"`, as TypeScript's `verbatimModuleSyntax` writes `import a, { type B } from "m"`), which the formatter drops, count as layout where the copy has that import, of the same default from the same module, without them; braces alone (`import {} from "m"`) are kept as written, as TypeScript drops those and keeps `import "m"`.
An object (or an object type) is laid out by its width alone, not kept over lines where the file breaks one after its `{`, so two files alike but for that break print alike.
Each copy is kept and sent with the numbers of its blank lines that are its layout alone: blank outside a template, a string, JSX text or a comment, as the formatter keeps one wherever the file has one, and none where the copy without them would read otherwise.
When 16 files are already waiting, it answers `429 pretty-busy`.
Formatted copies are encrypted like the bundle where storage is encrypted (see [STORAGE-ENCRYPTION.md](../server-managed/STORAGE-ENCRYPTION.md)) and removed with it.
JSON files of up to 4 MiB are pretty-printed in the viewer instead, in any bundle, once the toggle is on, held to the same: a file with a key given twice, keys out of the order JavaScript keeps them in, or an escape or number written otherwise than `JSON.stringify` writes it, is refused, as is one with lone surrogates or whose copy would run past 16M characters.
Source maps of up to 4 MiB are listed in the viewer instead, in any bundle, once the toggle is on: their values alone, each key in order, a list an item to a line, each source's text line by line, and the mappings a line of the generated file to a line, each segment's values as the format writes them, from the one before.
A character that shows as another or as none (a bidi control, a zero-width one, a line separator) is written escaped.
A listing reads back to the map's very text, line end after it and all, so a map not written as `JSON.stringify` writes it, an index map, or one whose listing would run past 16M characters is shown as published.
Compare draws two maps' listings only where what it draws reads back to the new map: the old side must be the old map's listing, and the changes shown, made to it, must read back by `JSON.stringify` to the new map's bytes; otherwise it draws both as published, and the toggle says why.
Compare's **Hide renamed names** and **Hide type-only changes** are worked out on the server; reviewed code is only parsed, never compiled or run.
These requests check access before they work and again before they answer.

## Dependency review

Where the repository a Stasis bundle is attached to reviews dependencies, its Overview shows a **Dependency review** line: whether the npm versions the bundle holds pass their reviews, as the lockfiles installing it lock them at the commit it was built from.
See [A bundle's dependencies](./dependency-review.md#a-bundles-dependencies).

## Validation

A Stasis bundle's Overview has a **Validation** line with a **Validate** button, which checks that the bundle holds what it says it does by Stasis's own validation (`@exodus/stasis/validate`), the rules [`stasis validate`](https://github.com/PreventiveMeasures/stasis/blob/main/doc/validate.md) checks a bundle by: its own code as GitHub has it at the commit its stamp names (a commit of the repository's own history, not a fork's), and each dependency as its published package has it, held to the lockfile installing it there.

The app reads the repository its own way: own code by git's blob ids of GitHub's listing of the commit's tree, each listing held to its tree's id, so no file of it is downloaded (where GitHub cuts the listing short, a directory at a time, into those holding the bundle's files alone), under the directory it was built in (the stamp's, else the bundle's location).
Where no lockfile of the repository can be held to, the dependencies are held to their registry's integrity alone, and the line warns why.

The line says **Valid**, **Invalid** or **Incomplete** (nothing failed, but some files weren't checked, packages not reached within 4 minutes among them); **Details** names the ref holding the commit and the lockfiles held to, and lists the files failing or left unverified, up to 500, and the packages failing, unverified or patched, and why.

Own code is checked only for a reader who may read all of the bundle's repository, with their own GitHub access, which is checked again after it is read.
A validation that checked own code, kept or new, is shown only to a reader who still may read all of the repository once it is read; a reader who no longer may is shown the one that didn't check own code instead, or refused a new one.
For a bundle of no repository or commit, or a reader of only part of its repository, the dependencies are still validated, without the lockfiles (each held to its registry's integrity alone, without their patches, and with no version told apart as from git), and the line warns that own code couldn't be verified, and why.

Validations are kept for a month, by the bundle, its location and whether own code was checked, and shown to the next reader of the Overview without fetching anything: a reader of all of the repository sees the one that checked own code (else the other), and any other reader only one that didn't.
**Validate again** replaces it.
A validation needs the CSRF token; two run at once per server instance (`429 validation-busy`), and requests for the same one meanwhile share it: for one checking own code, only the same reader's, as it reads the repository with their GitHub access and checks theirs again after.
Private scoped npm packages are fetched with the server's [npm token](npm-viewer.md#npm-tokens) for their scope, as builds fetch them.

## Bundle advisories

The bundle view's **Advisories** tab audits the bundle's dependencies:

| Ecosystem | Advisory source |
| --- | --- |
| npm | The registry, plus OSV for public packages |
| Cargo, Composer | OSV |
| Soldeer | Published repository advisories |
| GitHub | Published repository advisories, plus OSV's, as a GitHub Action, for a repository github.com serves to anyone |

- A `github` dependency's repository counts as public only when github.com serves it without credentials; that answer is kept for a month, and a private or deleted repository's name is never sent to OSV.

- A dependency counts only when the bundle records an evidence file for it, as `stasis audit` does.
- The audit can be limited to the packages one of the bundle's reasons recorded (`?reason=`), or to those one of its entry points reaches through its imports instead (`?entry=`).
  Entry points are offered, here and in the Treemap, the Graph and Scans, only where some reason records more than one of them; a bundle recording no reasons counts as one.
- Composer dev versions, git or unknown-source crates and unsupported ecosystems are listed as skipped and never sent upstream.
- Maintainer-published advisories of the repositories the packages name are shown as last known, without waiting on GitHub: a listing not known yet counts as none, and stale or unknown listings are fetched in the background for the next view.
- **Recheck against repositories** asks GitHub for those listings first, waiting up to 30 seconds, and looks up the repository of packages that name none, as `stasis audit --repo-advisories` does; those it couldn't recheck in time show their last known advisories.
  It asks 8 repositories at a time, ahead of the background fetches, and skips listings fetched in the last 10 minutes, so each recheck goes on from where the last one stopped.
- Beside the recheck, a GitHub bar shows how many of those repositories' listings are fresh (fetched within 90 minutes), cached (last known, older) or unknown (never fetched), with the ones not fresh named in its tooltip.
- View and triage users need bundle access and the team's `security` permission; `dependencies` is not required.
  `?team=<id>` limits the grant to one team.
- Credentials go only to GitHub, never to npm, OSV or other registries.
  GitHub requests use the viewer's stored token; public links and viewers without a usable token, or whose token gets a `401`, read anonymously.
- An npm-only audit contacts only npm and OSV.
- Repository advisory listings are kept for good and shared across viewers, since only public repositories publish them, and rechecked in the background once 90 minutes old.
- Which npm packages npm answers for anonymously is cached for a month and shared across viewers; only public names are kept.
- Failures return `502 upstream-unavailable`, without source contents or findings; an oversized package inventory returns `413` before upstream is contacted.

Report-scoped sources (`/api/reports/:id/sources`) include only the source paths cited by findings the team can see, and access is checked again before they are streamed. For those paths' packages they also carry the GitHub repository and full commit each package records in the bundle, where it records both. A finding's evidence in a dependency links there, in the card and in the issue drafted from it.
