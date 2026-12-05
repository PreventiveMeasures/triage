# Managed browser navigation

Every page of the managed UI has its own URL, so links, reloads and Back and Forward work.
A team's workspace can also be shared read-only through a public link that needs no GitHub sign-in.
This page describes public links, which are an external API, and lists the page routes and who may open them.

## Public workspace links

Set `DEEPVIEW_ALLOW_SHARE=1` to turn on public links.
Any other value, or none, disables sharing and every existing link.
Turning sharing off does not delete links, so turning it back on makes unrevoked links work again.
Links also work on combined managed + E2E deployments.

- A manager can share a team they belong to, and an administrator can share any team, with the sidebar's **Share public link** button.
- The share dialog creates a link, with the **Security** and **Dependencies** permissions both off by default, and can revoke all of the team's links.
- Manage's **Links** tab lists links by team, with their creator, creation time and permissions.
  Managers see their own teams' links, and administrators see all links.
  **Edit** changes a link's permissions without changing its URL, or revokes it.
- Only token hashes are stored, so a link's URL cannot be shown again.
  Copy it before closing the dialog.

### What a link exposes

A link is read-only, like the Viewer role: triage, fix links, flags and colors show with their controls disabled, and comments are read-only.
It exposes the team's currently published reports, including reports published later in the team's repository paths, with their links, triage, comments and cited source files.
Whole-repository team grants also expose their bundles, and directory-only grants expose only cited source files.
Published advisories require the **Security** permission.
The security and dependency finding filters apply alike to report data, comments, triage and cited sources.

A link never exposes:

- drafts, or any other team's workspace
- GitHub pull request metadata, bundle commit details and tags, or user avatars and the names users chose: a comment's author shows by login
- finding triage history, even when a login cookie is also present
- any global endpoint, mutation, cleanup or sync transport

### Tokens and lifetime

New links use `/team/<team-slug>#public=<link-id>.<token>`, and older links with a team ID before the token still work.
The token holds 256 random bits, and only its SHA-256 hash is stored, apart from sessions.
The eight-character link ID is a prefix of that hash, shown in the dialog and the Links tab to match a URL to its entry.
Only the full token resolves a workspace, and the slug and link ID cannot grant access or select another team's data.
The token stays in the URL fragment as the user navigates, and is never sent in page URLs or kept in local storage.

Links survive restarts and the issuer's logout.
Reads recheck the link's current scope after slow storage or upstream work.
A link stops working when:

- it is revoked
- sharing is disabled
- the team is deleted
- its issuer is no longer an administrator, or a manager who is a member of that team

### Endpoints

Managing links requires an authenticated team manager or administrator, and mutations also require same-origin access and CSRF.

| Request | Effect |
| --- | --- |
| `GET /api/admin/links` | Lists the links within the caller's scope |
| `GET /api/teams/:id/share` | Lists one team's links |
| `POST /api/teams/:id/share` | Creates a link with `{ security, dependencies }`, where only literal `true` opts in |
| `PATCH /api/teams/:id/share/:id` | Replaces a link's permissions |
| `DELETE /api/teams/:id/share/:id` | Revokes that link |
| `DELETE /api/teams/:id/share` | Revokes all of the team's links |

A link holder sends the token from the fragment in the `X-Deepview-Share` header, without cookies.
A supplied token takes precedence over any login cookie.
It may call only these read-only routes, and every other route is denied:

- `/api/shares/:linkId/workspace`, for the token's own workspace only
- `/api/teams/:id/{shared,reports,trees,feed,annotations}`
- the `triage`, `comments` and `sources` routes of reports the link can see
- the `metadata`, `contents`, `download`, `pretty`, `advisories`, `rename-diff`, `type-only` and `comparison` routes of bundles the link covers, where a comparison must be with another of those bundles

## Page routes

Build the UI with `pnpm build` before starting a managed or combined server.

| URL | Page |
| --- | --- |
| `/` | Team landing and login |
| `/team/:team[/{files,reports,bundles,repositories}]` | A team's findings, files, reports, bundles or repositories |
| `/team/:team/risk` | A team's Risk, scanning its repositories as it opens (manager or admin, of a team with repositories) |
| `/team/:team/dependencies[/:tab]` | A team's Dependencies: `versions`, `branch`, `reviews`, or none for Pull requests |
| `/team/:team/dependencies/review/:repoId/:number` | A pull request's versions reviewed together, of a repository the team's Dependencies reach |
| `/team/:team/report/:report[/files]` | A report's findings or files |
| `/team/:team[/report/:report]/finding/:findingId` | A finding, in a team or a report |
| `/team/:team/bundle/:bundle[/:tab]` | A team's bundle |
| `/manage/bundle/:bundle[/:tab]` | A bundle with no accessible team (manager or admin) |
| `/repo/:repoId[/:commit[/:tab[/:subtab]]][?path=:dir]` | A repository directory at its default branch or a commit, on Code, Search, Treemap, Compare, or an Activity view (`commits`, `issues`, `pulls`, `agents`, `pulse`, `replay`); a view's pick past its first is a sub-tab: `issues/closed`, `pulls/closed`, `agents/:agent`, `pulse/{week,quarter,year}`, `replay/{100,1000}` |
| `/repo/:repoId/pull/:number` | A pull request's changes, from where it left its base to its head (not linked from other pages yet) |
| `/npm[/:name[@:version][/:tab]]` | npm package lookup, or a version; `:version` may be a dist-tag |
| `/npm/:name@:version/review[/:base@:baseVersion]` | Review a package, or an update from a base version |
| `/manage[/{bundle,scans,report,history}]` | Manage overview, Bundles, Scans, Reports, Activity history (`?actor=:login` filters it) |
| `/manage/{deduplication,repositories,users,team,import}` | Admin pages |
| `/manage/risk/{all,team[/:team],repository[/:repoId]}` | Admin: Risk, scanning every repository, a team's or one repository; without a team or repository, one to choose |
| `/manage/links` | Public links, only while sharing is enabled |
| `/my/{profile,reviews}` | Profile and linked GitHub accounts, My reviews |

On bundle, repository and npm version pages, `…/code/:file` opens Code at a file, and `…/compare[/:other[/code]]` opens Compare with another bundle, commit or version.
A review's URL, and a pull request's changes', also says how its diff is drawn: `?hide=whitespace`, `?hide=type-only` or `?hide=whitespace,type-only` hides those changes, and `?pretty=on` pretty-prints, or `?pretty=folded` for JSON's folded layout, which then folds every JSON file, offered by its toggle or not.
Pressing a toggle replaces the URL, the review's own pickers and the Review tab keep the settings, and a review URL without them opens with them off.
A value the page doesn't know is left out rather than refusing the link.
Older names still open: `/diff` opens Code, `history` opens Commits, `/manage/code/` links open the `/repo/` page, and `/manage/risk` and `/manage/repositories/risk` open `/manage/risk/team`.

Teams, reports and bundles have persistent, server-assigned slugs: the last UUID component when it is unique, and otherwise the full ID.
Finding IDs are percent-encoded as one path component, and a finding opens only under a team or report.

A finding link has to match only its finding, and its team and report say which copy to prefer.
Where that copy is gone, not the user's to open, or without the finding, the nearest accessible one opens instead, and the URL changes to it:

1. another report of the same team
2. the same report in another team
3. any other report holding the finding, or for a link naming no report, the team holding that report

Access and serving:

- Manage pages require a manager or admin, and the admin pages require an admin.
- A team's Risk tab requires a manager or admin and a team with repositories, and is hidden otherwise.
- Team, report and team bundle URLs require the user's access to that team.
- A page the user cannot open returns to the landing page, as does a finding link whose finding is in no report they can open.
- Finding triage history requires an authenticated `triage`, `manage` or `admin` role and access to the finding.
  Triage users must name their team, whose security and dependency filters apply.
- Browser history holds only a navigation generation, never report or triage data.
- Managed and combined servers serve the entry HTML for page `GET` and `HEAD` requests, including direct loads of nested URLs.
  `/api` and `/api/*` always stay API routes, and missing assets and other methods never get the entry HTML.
- E2E and local mode do not use these routes, and switching mode returns to `/`, so Back cannot reopen the old managed pages.

## Compare

Compare reviews the changes between two bundles of the same repository, two commits, or two npm versions.
The first picker chooses what to compare with, the second the side that is open, and changes read from the first to the second.
Its Overview counts files, size and lines of code on each side, and its Code view shows the diffs beside a tree of changed files.
Each file is flagged where it is hard to review or risky: unusual characters, large or obfuscated content, entry points and licenses, install scripts, code capabilities (`eval`, `child_process`, `credentials`, `whole env`, `publish`, `shell`, `persistence`) and hosts known from malicious packages, each marked when new.
Between stasis bundles it also compares each file's recorded format, execute bit and entry-point status.
Whitespace changes can be hidden in JavaScript, TypeScript, JSON, CSS, Sass, Less, HTML, XML, PHP, shell, C, C++, Java, Kotlin, Swift, C#, Go and Rust: a line's indentation, and a newline added or dropped at the end; other languages, such as Python and YAML, always show them.
Strings aren't read, so a line re-indented inside a multi-line string, a template or a heredoc reads as indentation too.
Where tabs and spaces are mixed, whitespace changes show, with a note why.
A changed line too long for a word diff, a minified one's, has what changed in it marked between what its two sides share at either end.
For repository directories, see [code-viewer.md](./code-viewer.md).
