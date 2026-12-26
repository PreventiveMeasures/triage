# Repository code viewer

The code viewer lets team members read a connected repository live from GitHub, in the same bundle view an npm version uses.
It has the **Treemap**, **Code**, **Search**, **Compare** and **Activity** tabs, and Activity holds the **Commits**, **Issues**, **Pull requests**, **Agents**, **Pulse** and **Replay** views.
Every tab reads GitHub live, with the reader's own GitHub access, within their teams' grants.

## Opening a repository

A repository opens from the `</>` on its row on the Repositories page, or from its row on a team's Repositories tab.
A team's Repositories tab also shows each repository's last commit on its default branch under its name, its short hash and date, with its subject, author and time in its tooltip.
For a repository the team has at one or more paths, it is the latest commit within them.
It reads as the code viewer does, with the same gates, and never holds up the tab: the commit last read shows at once, then the latest replaces it (`GET /api/admin/repositories/last-commit`).
The commit each reader was last told comes with their team catalog (`GET /api/teams`, each repository's `lastCommit`), so a row shows it as the tab first renders; the server forgets it once GitHub refuses that reader the repository.
Left of it, a sparkline draws its commits a week over the past year, within the team's paths, summed over them where it has several (`GET /api/admin/repositories/commit-weeks`). It is read after every row's commit, kept as the last commit is, and comes with the catalog too (`commitWeeks`). It is hidden where the tab is too narrow for it.

A Stasis mark beside its name tells that the default branch holds a `stasis.config.json` within the team's paths or their parents, as a risk scan of them reads them, and names them in its tooltip (`GET /api/admin/repositories/stasis-configs`). It is read and kept as the sparkline is, and comes with the catalog too (`stasisConfigs`).
Its route is `/repo/<repo id>`; see [page routes](./navigation.md) for the full set.
It opens the default branch's head, and the route then names that commit, so a link or a reload shows the same files after the branch moves.

The header picks the repository (among those the reader may browse), the revision (a branch, a tag or a commit) and the directory.
It also links the commit's tree on GitHub, and each file links to itself on GitHub at that commit.
Switching revision keeps the directory and the tab.
The tabs work while a directory's files are still loading: Activity's views show at once, since they read no files, and the files keep loading behind them, so going back to Code, Search, Compare or the Treemap picks up the same download instead of starting again.
Issues, Pull requests, Agents and Pulse cover the whole repository, so they show no revision or directory, and don't wait for the commit that the route will name.
Activity's code loads as soon as the page is idle once a repository is opened, so its views open even where the app was updated since.
A part of the app not loaded before an update that replaced it says that the app was updated and offers **Reload**.

## Who can see what

| Reader | Can read |
| --- | --- |
| Team member with the view role or above | A repository their team has a grant for, within the grant's paths, and only where their own GitHub account can read it or it is public |
| Admin | Every connected repository, but only where their GitHub account can read it or it is public |
| Anyone else | Nothing |

Every read passes both gates, on its own, each time:

- Managed access: an admin, or a team member whose team's grant covers the path.
- GitHub access: the reader has GitHub read permission on the repository, or GitHub says it is public right now.

Security rules:

- Public visibility comes from GitHub on each check, never from stored flags.
- Admin status does not bypass the GitHub gate.
- The App installation's access to a private repository is never a user grant.
- The credential the server reads with stays on the server and is never sent in a response.
- A non-admin sees only their teams' directory grants and the directories above them needed to reach them.
- A directory the reader's grants reach only part of lists only its subdirectories to open; reading its files or history is `404 no-directory`.
- Treemap, Code, Search, Compare, Commits and Replay read a directory only where the grants reach all of it.
- Issues, Pull requests, Agents, Pulse, Commits' **All branches** and a [pull request's changes](#a-pull-requests-changes) need grants that reach the whole repository (`404 no-directory` otherwise).
- After each GitHub read, both gates are checked again before anything is sent.
- The server shares what it read from GitHub between readers, but checks each reader's access on every request.
- When GitHub refuses a later read (the App's permission withdrawn, or the repository or item gone), the shared copy is dropped and the next reader is refused the same way.
- The browser holds file contents in memory only while it shows them.

## What needs a GitHub token

The server reads with the reader's GitHub sign-in, else the repository App's installation, and a public repository may have neither.
A nonpublic repository is always read with the App's installation.

| View | Public repository without a token |
| --- | --- |
| Treemap, Code, Search, Compare, Replay | Works |
| Commits, a revision's history | Works |
| Commits, **All branches** and squash merges | Falls back to the revision's own history |
| Issues, Pull requests, Agents, Pulse, a pull request's changes | `403 github-token-required` |

For the App permissions a nonpublic repository needs, see [Issues and pull requests](#issues-and-pull-requests).

## Code, Search and Treemap

**Code** shows the directory's files, and **Search** searches their text, as in the [npm viewer](./npm-viewer.md).
**Treemap** draws the directory by file size.
While the files load, or where the directory is too large to open, the Treemap is drawn from GitHub's tree listing alone, so its cells open nothing.
That listing keeps the 75,000 files nearest the root, and the Treemap says so when it leaves some out.

## Directory limits

A directory is read whole, and its own limits are separate from a package's.

| Limit | Value |
| --- | --- |
| Files in the directory's tree | 80,000 |
| Bytes in the directory's tree | 256 MiB |
| Tar stream | 384 MiB |
| Tar entries | 160,000 |
| Files as JSON | 384 Mi characters |

Past any of them the answer is `413 directory-too-large`.
Code, Search and Compare then say why and list the subdirectories to open instead, while Treemap and Commits still work.

Symlinks may point anywhere inside the repository, and are listed with their targets.
An absolute symlink, or one that climbs above the repository root, makes the directory `422 directory-unreadable`.
So does any other tarball that holds no tree git writes, such as one with a file name that isn't UTF-8.
A tarball that holds a tree other than the directory's is `502 github-malformed`.

Directory loads share the npm viewer's load capacity, and a large directory takes more of it.
When it is full, the answer is `429 repository-busy`.

## What the server keeps

The server keeps what GitHub answered about a directory's tree in its database, for every instance: the tree at a directory of a commit, and how many files it holds.
It also keeps each directory of the default branch's head, as it was sent, in its byte storage (Vercel Blob, or files beside the database).
A directory kept there opens again, by the branch or by its commit, without asking GitHub for its files.
Directories of other branches, tags and commits are read from GitHub each time.
A read of the default branch that finds it at a new commit removes what was kept at the old one.
A repository renamed has what was kept under its old name removed the same way.
Deactivating or removing a repository removes what was kept of its code, including what a read still in progress then would keep.
A directory that comes to more than 64 MiB once compressed is not kept.
A kept directory is read within the same load capacity as one read from GitHub, taking one place, so it too can be `429 repository-busy`.
With [storage encryption](../server-managed/STORAGE-ENCRYPTION.md), what is kept is encrypted at rest.
Nothing kept is per reader, and every read checks the reader's access before and after, as a read from GitHub does.

## Compare

**Compare** compares the directory with itself at another revision.
Its Overview lists the files added, removed and changed, and its Code shows them as a diff.
It shows none of a package's risk, alerts or dependencies.
Each side picks a branch, a tag or a commit, and **Swap** exchanges them.

## A pull request's changes

`/repo/:repoId/pull/:number` shows a pull request's changes, as GitHub's **Files changed** does, in the viewer an npm package's Review uses, without verdicts or notes.
No page links to it yet.
Its header names the repository, the pull request's state, title and number, and links to it on GitHub.
Above the diff it says who asks to merge how many commits from which branch into which, GitHub's count of lines added and removed, and the comparison's own counts.

It compares the whole repository at two commits:

- The merge base of the pull request's base and head, which GitHub's comparison of the two names (`GET /repos/:repo/compare/:base...:head`, past its first page, so its list of files is not sent).
- The pull request's head, read from the base repository, so a fork's head opens too, even once the fork is deleted.

`GET /api/admin/repositories/pull?repoId=&number=` answers both commits and what the header shows.
It needs a grant that reaches the whole repository and a GitHub sign-in, as the Pull requests view does, and on a nonpublic repository the App's Contents and Pull requests read permissions.
The server stores none of it: it asks GitHub each time, revalidating the answer it last had by its ETag.
Each commit is then read as Code reads a directory, within the same [limits](#directory-limits), and compared in the browser, which keeps neither once the page is left.
Within Review's limits (50,000 lines, 2 MiB) every file's diff shows in one scroll; past them, one file at a time.

## Activity

**Activity** shows what happens around the code, in six views, each with its own route: `commits`, `issues`, `pulls`, `agents`, `pulse` and `replay`.
It opens on the view last shown, or on Pulse.
A view's pick other than its default is part of the route too, as in `pulse/year`, and switching views, directories or repositories keeps each view's last pick.
None of these views reads the directory's files, so they work where the directory is too large to open.

The server keeps what each view opens with for 30 days, and shares it with everyone whose grants reach the whole repository.
A view first opened within two minutes of the last read shows what was read, asking GitHub nothing.
Later, it opens at once on what was kept while the server reads GitHub again behind it, and the tab asks again and shows what changed in place, keeping any older pages already loaded.
The server answers that ask once it has read GitHub, or after five seconds with what it has; where that is still old, the tab asks again after a second, then twice as long each time, seven times in all.
A reader who comes back to a view, or to the browser tab showing it, sees what it showed, read again the same way where that was over half a minute ago (a minute for pull requests).
Once the first page of issues or pull requests is read again, so is the second where it is loaded, so one closed since leaves the open ones.
Where the first was read over five seconds before the second, as for another reader, one that neither holds stays till they are next read, as it may have been updated in between.
A reader whose requests GitHub limits is shown what was kept until GitHub allows them again.
A view left stops asking.
A list's later pages and an item's popup are read from GitHub again before they show where they were kept over two minutes ago, and show as kept where GitHub fails.
Where what it shows is over an hour old, the bar says **Updating…** (in Agents, on its ring), or **As of** its time where GitHub could not be read again.

## Commits

**Commits** lists commits like `git log --oneline --decorate --graph`: short id, branches and tags, subject, authors and time, beside a lane graph.
Clicking a line opens that commit.

- **All branches** (the default) lists every branch, like `--all`.
- **Unmerged** lists the commits the default branch does not reach, like `git log --all --not <default>`.
- **Older commits** loads more, and loads on its own as the scroll nears the end.
  Lines are drawn two hundred at a time as the scroll nears them, so the browser's find reaches only those drawn; the End key and printing draw all that are loaded.
- A pull request squashed into a listed commit is drawn as the merge it was, with its own commits on a lane.
  The commits are sent without waiting for GitHub to look these up; the lookup goes on behind, five hundred commits at a time, and the tab, while it shows, asks for these alone, every 3 seconds at most and up to ten times, to draw those found.
  **Unmerged** waits for the first of these asks, then lists its commits without counting them until all are looked up.
- A directory below the root lists only the commits that touch it, without a graph.
- Repositories with more than 5,000 branches leave the rest out, and the tab says so.
- Where the server keeps no branches yet, the default branch's newest commits show first, the bar says **Reading the other branches…**, and the rest are drawn in once read.
  Where they can't be read, those shown stay and the bar says why.

Each page of history is read from GitHub once and kept, five branches or starting points to a query.
A query GitHub stops at its ten-second limit is retried in halves, down to one page, then that page shorter (50, 20, 5 and 1 commits, since their lines are what GitHub takes long on), and each page is kept as its query answers, so a read that fails still leaves less for the next.
What **All branches** opens with is kept in one piece too, once all its squashed pull requests are looked up, until a branch moves or more of its history is read.

A commit shows its author, then its co-authors from its `Co-authored-by:` trailers, then any agents its message marks (see [Agents](#agents)).
The server reads each commit message for these and keeps only who it names (their names, addresses and accounts) and the marks agents left in it, never the message.
Which of them are agents is told as each answer is sent, by the agents the app knows then, so an agent it learns of shows on pages already kept, with no reading GitHub again.
Answers name them, never their addresses.

## Issues and pull requests

**Issues** and **Pull requests** show the repository's items as a grid of tiles, the most recently updated first.
**Open** and **Closed** pick which to show, each with its count; for pull requests, Closed includes merged.
Closed is at `issues/closed` or `pulls/closed`.
A **Filter** matches every typed word against number, title, author, labels and branch.
Items load fifty at a time, and more load as the scroll nears the end.
Where GitHub takes too long over fifty pull requests, they load twenty or five at a time, and fifty are tried again a day later.
Where more than fifty changed since the list shown was read, it starts over from its first page, as those between were never read.

A tile shows the title, number, author, age, labels and comment count, and for a pull request its branches, lines changed, review state and checks.
An open pull request's tile also shows its reviews:

- each reviewer's latest review, dimmed where it was on an earlier commit;
- Copilot's code review and agentic workflow (gh-aw) reviews, by their bots;
- Codex's review, from its summary comment: reviewed, reviewing, asked again or failed;
- open review threads, with the gravest badge (P0 to P3);
- **Unreviewed** where no review is on the latest commit.

A pull request author's own replies in their threads do not count as reviews.

Clicking a tile opens a popup with the description, linked items (what a pull request closes, or what closed an issue), commits, files changed, who merged it, its reviews and open threads, and **Open on GitHub**.
The description is shown as the Markdown written, never GitHub's HTML of it, and is shortened past 20,000 characters.
A pull request that changes a lockfile also shows the package versions it adds; see [dependency review](./dependency-review.md).

A nonpublic repository's items are read with its GitHub App installation, which needs these permissions (see [creating GitHub issues](./reports.md#creating-github-issues) for the App setup):

| Permission | Without it |
| --- | --- |
| **Pull requests: read** | The Pull requests tab fails with `502 github-status-403` and says so |
| **Checks: read** and **Commit statuses: read** | Tiles show no checks |

Where GitHub refuses only reviews, threads or comments, the tiles show none of them.

Other GitHub failures the tabs report:

| Error | Cause |
| --- | --- |
| `502 github-timeout` | GitHub took too long (it stops a query after ten seconds) |
| `502 github-status-403` | The token lacks a scope, or the App lacks a permission |
| `502 github-malformed` | GitHub answered with an error of no named type |
| `404 github-not-found` | No issue or pull request has that number |

GitHub's own error text is logged on the server only.

## Agents

**Agents** shows the work sessions agents did in the repository, in the same tiles, the most recently active first.
A session holds its tasks: the pull requests it opened, and the commits it pushed straight to the default branch without a pull request.
**All**, **Claude**, **Codex** and each app agent with sessions pick whose sessions show, and **Filter** matches title, author, branch, number, commit or session id.
One agent's sessions are at `agents/<agent>`, as in `agents/codex`; while none of its sessions is read, All shows.
Clicking a tile opens the session: its pull requests, issues, commits and branches, and a link to where it ran.

Agents are recognised by what they leave on GitHub:

| Agent | Recognised by |
| --- | --- |
| Claude | `https://claude.ai/code/session_…` or a `Claude-Session:` trailer; `Co-Authored-By: Claude … <noreply@anthropic.com>`; `Generated with [Claude Code]`; a commit Claude authored; a `claude/…` branch |
| Codex | `https://chatgpt.com/codex/tasks/task_…`; `Co-authored-by: Codex <codex@openai.com>`; a `codex/…` branch |
| Neo | A line starting with U+1F916 then `Generated with [Neo](`; account 274065190, or its GitHub App's (3115942) bot, 268952163; a `neo/…` branch |
| Copilot | Account 198982749 (`Copilot`, `copilot-swe-agent`); a `copilot/…` branch |
| Dependabot | Account 49699333 (`dependabot`, `dependabot[bot]`); a `dependabot/…` branch |
| Cursor (commit lines only) | `Cursor Agent <cursoragent@cursor.com>` or a `cursor.com/agents?id=bc-…` link |
| Any of these | A pull request label naming the agent, alone or after `agent:` or `agent/` |

Everything that names one session joins it; otherwise one branch is one session, and each app agent's pull request is a session of its own.

Privacy and spoofing rules:

- Only an item's own texts are read: a pull request's body and its head and merge commit messages, a commit's message, and a branch's tip commit.
- Comments and issue bodies are never read, since anyone can name a session in a comment.
- Only what the texts tell (sessions, marks, fingerprints) is answered, never the texts.
- The server serves avatars only for the known agents' own GitHub Apps and accounts, which the browser keeps a day.

Pull requests, commits, branches and issues are read apart, and sessions show as each arrives.
The last year loads by itself, with nothing to press: the first time a repository's agents are opened its pull requests are read a hundred first, then up to five hundred at a time, and the ring in the bar fills as they are.
They are the ones [Pulse](#pulse) reads, kept for both.
Older work loads as the scroll nears the end, and stops after ten pages in a row that add no session; **Read older** then goes on.
If one of the four cannot be read, the rest still show, and **Retry** asks for that one alone.

## Pulse

**Pulse** shows how the default branch moves over a **Week**, **Month**, **Quarter** or **Year**: one, four, thirteen or fifty-two weeks up to today, in GitHub's weeks (Sunday first, UTC).
Month is the default, and the others are at `pulse/week`, `pulse/quarter` and `pulse/year`.

- Figures: commits, contributors, pull requests merged and opened, issues closed and opened, and lines added and removed.
  Commits, pull requests and issues are compared with the same days of the week one period earlier.
- **Commits** and **Lines** plot each day or week; clicking a column scopes the contributors to it.
- **Contributors**: the top eight by commits, with their lines; clicking one filters the plots to them.
- **Pull requests** and **Issues**: the ten latest merged or opened, closed or opened, with a link to all on GitHub.
- **When commits are made**: commits by weekday and hour, in each author's own time zone.

Merge commits are left out.
While the year's commits are still being read, the tab shows its progress and keeps asking until they are, more slowly while nothing new arrives; there is nothing to press.
The server reads on by itself, and a read cut short picks up where it stopped: what each read found is kept, so a branch that has moved on reads only its new commits.
A page of pull requests or issues GitHub stops at its ten-second limit is retried in halves, and one of the year's that still fails leaves those read before it kept.
A year of more than 10,000 commits is counted from GitHub's weekly statistics instead, so a week or a month then shows no lines and a day's contributors are its week's.
GitHub counts no lines at all for a repository of 10,000 commits or more.
While GitHub is still computing them, the tab says so and asks again until they are ready.

## Replay

**Replay** animates the revision's latest commits, as [Gource](https://gource.io) does.
Directories form a tree from the directory shown, with each directory's files as dots around it, coloured by file kind.
Each commit's author and co-authors fly to the files it changes, which show as added, modified or removed.

- **Last 100**, **Last 300** (the default) or **Last 1,000** picks how many commits play; the others are at `replay/100` and `replay/1000`.
- Merges are left out, and commits play oldest first.
- **½×** to **8×** set the speed, and the track under the canvas plays, pauses and seeks.
- It starts playing as it opens, unless the reader asks for reduced motion.
- The starting tree is read up to 75,000 files; beyond that the replay is drawn in part and its summary says so.
- If a page of history fails, Replay says so and offers **Retry**.
