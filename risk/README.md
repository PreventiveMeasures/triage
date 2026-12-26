# risk

`risk` tells a reviewer what calls for a look at an npm package version.
It holds every heuristic the npm viewer uses to flag a version or a file, kept apart from any view of them.
It also checks a repository's GitHub Actions (`actions/`, below).
It is plain JavaScript, with no DOM and no UI.

Only the managed server computes risk (`GET /api/npm/risk`, `server-managed/npm-risk.ts`).
The e2e and local modes never do.
The npm viewer reads what risk says of a version, and of a pair of versions, from that endpoint (`ui/view/npm-risk.js`, `file-risk.js`).
That covers its chips, its files' tags, and its dependencies' flags, tiers and ages; the viewer computes none of them.
The viewer still reads these from files itself:

- A Stasis bundle's file tags (`npm/files.js`), because no server provides them.
- What it does with a file: whether the file is minified (to pretty-print it, or to hide a minifier's renames in it), its characters (to show them), and its lines.
- What it lists: a version's dependencies and their changes, its install scripts, its downloads by week and month, and a release's age in its version list.

## Asking

```js
import { assessNpm } from './risk/index.js'

const assessment = await assessNpm('axios', '1.14.1', {
  oldVersion: '1.14.0', // compared with; true for one risk picks (below); without one, everything of the version is new
  fromEmpty: false, // true for an initial dependency review: compare every file with an empty package
  minimumReleaseAge: 14 * 24 * 60 * 60_000, // the default, two weeks; 0 for none, as a caller's own scopes take
  popularity: true, // the default; false for none, as a caller's own scopes take
  advisories: true, // the default; false to ask none of npm's advisories, as a scan asking them of a lockfile at once does
  osv: true, // the default; false to ask OSV of none, as a private package's name is never sent it (upstream sends OSV only names npm's registry serves anyone)
  github, // upstream's createClient(): with `advisories`, the advisories the version's repository publishes count too; none by default
  owned: name => name.startsWith('@mine/'), // the caller's own packages, a new dependency on one told no tier nor age; none by default
  cache, // as @preventive/upstream's CacheStore: read(type, key) and write(type, key, value)
})
```

## Picking the version compared with

A pair's findings flag only what is new against the version compared with.
So if that version is an attack's own earlier version, or one published with it, the findings hide what the attack injected.
With `oldVersion: true`, risk compares with the package's version most likely free of that (`npm/old-version.js` `npmOldVersion`).
The assessment's `oldVersion` names the version it picked.
If no version is below the open version, risk picks none and assesses the open version alone.

Each account gets a standing on the package as of when the open version was published (`npm/release.js` `npmAccountStanding`).
The `publisher` finding reports that standing, and the viewer tints it:

- `known`, green: an account that publishes one of npm's most downloaded packages (`@preventive/publishers`, `npm/manifest.js` `knownAccounts`), and only such an account.
- `maintainer`, yellow: one of the package's maintainers that no list knows, who has published the package for three months or more, or who published it first, as a sole maintainer has.
  For most packages, the package's own history tells what the list can't.
- `new`, orange: an unknown publisher new to the package, such as one taking it from its maintainers.

Among the versions below the open version, risk picks the highest one that meets these preferences.
If the open version is a release, releases are preferred.
The preferences apply in this order, and each applies only where some remaining version meets it:

1. If an account new to the package published the open version, prefer a version another account published, because an attack may have published more than one.
2. Prefer a version published before the open version, not after: one published since (a backport) is not the version it came from.
3. If the highest remaining version was published by an account of higher standing than the open version's publisher, prefer versions published by an account of that standing or higher, as when a package is taken from its maintainers.
4. Prefer a version published a day or more apart from any version since removed from npm, so that it is not part of an attack npm removed versions of.
   npm's document keeps a removed version's time, though not the version.
5. Prefer a version published a week or more apart from the open version, so that it is not one of an attack's, and on npm for a month or more, so that it has been looked at.
   A version published by a known account other than the open version's publisher is trusted however new, because a taken account leaves other accounts' versions alone.
   A version published by another of the package's maintainers is held to the week rule alone, because a maintainer no list knows of is taken with its peers as often.
   Versions published by the open version's own account are held to both rules, because that account may be the one taken.
6. Prefer a version npm doesn't say is deprecated, because a maintainer may have taken it back.

The highest version is in the open version's branch (`1.x.y`, `0.2.y`, `0.0.y`) where one is there, else in the closest branch below.
The pick uses npm's document alone, which risk reads at most once per assessment, and risk keeps the pick for an hour.
No tarball is read for the pick.
As with any version compared with, the picked version's tarball is read only where its files could change what is found.

`npmLastingRisk(other, base?)` (`npm/assess.js`) computes the part of an assessment that holds whatever the time, from versions held as the viewer holds them.
`npmAssessmentOf` makes an assessment from that and what is told fresh.
The managed server uses both, and so do tests of versions they hold.

`assessNpm` itself reads npm's registry, npm's advisories (as `npm audit` asks for them, through upstream's `advisories`) and npm's downloads API.
It keeps what it reads in `cache`, each record under its own type, so the caller can route each type where it belongs:

| Type | Key | What | Changes |
| --- | --- | --- | --- |
| `npm/tarballs` | `<name>@<version>` | a version's tarball, its bytes (upstream's `getTarball`, checked against its integrity) | never |
| `risk/npm/versions` | `<name>@<version>` | what its document says: manifest, publish time, dist | never |
| `risk/npm/packages` | `<name>` | its deprecated versions, those npm removed, whether npm took it down, and npm's ETag for its document | asked again after an hour, only whether it changed where the ETag is kept |
| `risk/npm/old-versions` | `<name>@<version>` | the version risk picked to compare it with, or none (`oldVersion: true`), with the ETag of the document it was picked of and when time alone could change it (`settles`) | picked again after an hour, unless npm says the document is unchanged and it hasn't settled |
| `risk/npm/advisories` | `<name>@<version>` | npm's advisories of it, and where `osv`, OSV's records of it npm's registry hasn't (upstream's `osv`) | asked again after an hour |
| `risk/npm/public` | `<name>@<spec>`, a dependency by its spec | when a public package (a dependency) was first published, and the version its spec installs (`installs`) | asked again after an hour |
| `risk/npm/downloads` | `<name>` | its downloads a day, and when they were asked; `npmReadyDownloads` keeps many at once, unscoped ones in one lookup of 128, and `npmReadyDownload` one, so that assessments ask npm none | asked again after a week, as the tier they put it in hardly moves in one |
| `risk/npm/assessments` | `<reading>/<name>@<version>[..<old>][~<removals>]` | what of an assessment holds whatever the time | read anew when `RISK_VERSION` moves, and a pair another account published as npm removes a version, as its publishers' standings may change |
| `risk/npm/summaries` | as `risk/npm/assessments` | the same without its files' stamps, a hundredth of it, read where `files` is false | as `risk/npm/assessments` |

A cache may also offer the optional `readEach(entries)`, which reads records of any types at once.
Each entry is `[type, key]`, and the answers come back in the same order, with null where nothing is kept.
Where a cache has it, risk reads a package's record and its versions' records together in one call.
Without it, risk calls `read` once per record.

A kept assessment needs no tarball.
Against `oldVersion`, the old version's tarball is read only where its files could change what is found (`npm/compare.js` `npmBaseFilesTell`).
The open version's files are read first.
A pair's file findings only ever flag what the open version's files hold that the old version's didn't.
So the old version's files are read only where one of the open version's files does one of these:

- runs code beyond itself
- names a service under one of the hosts' tags, or a host past `ALLOWED_HOSTS`
- bears an obfuscator's fingerprint
- has a line over 2,000 characters
- is large code, or code that isn't text

They are also read where the old version's files could change what its install ran: a `binding.gyp`, a bundled package with install scripts, or a command in a gyp file.
Otherwise npm's document alone tells of the old version: its publisher, provenance, install scripts and dependencies.
What depends on the time is told fresh on each call: malware, a deprecation, being too new, popularity, and a new dependency's tier and age.

For a scoped package, risk asks for the package assessed with the npm token the environment has, as upstream asks.
It asks for its dependencies' downloads and first publish with no token.
So a private dependency reads as unknown, not unpopular.

Risk is bounded, however a package is made:

- For each file, it reports the first 100 places the file does each thing it runs or names each exfiltration service.
- For each file, it reports the first 1,000 hosts the file names.
  A `github.com` URL whose path is 4,096 characters or longer is named by its repository, whatever page it is.
- It judges how a file's lines are minified by the file's first 4 MiB.
- It follows no file an install's command runs in a directory whose path is over 1,024 characters.
- It refuses an assessment past 16 MiB as JSON (`package-too-large`).
  It measures files as it reads them, for either version read, so that it never holds more.
- It gives up on each request it makes of npm itself after 30 seconds, and on a tarball upstream is still downloading once `signal` aborts.
- It asks after the packages of at most 100 added dependencies, and leaves the rest unknown.
- It reads a package's document up to 64 MiB, a tarball's tar stream up to 96 MiB as it unpacks, and its files up to 20,000 and 64 MiB, as the npm viewer does (`NpmRiskError` `upstream-too-large`, `package-too-large`).

A caller that holds its reads of npm to its own bounds asks for documents and tarballs itself:

- `packument: (name, { authorized, signal, etag }) => document | null`, where `authorized` is true for the package assessed, not its dependencies.
  It may answer `npmPackument(document, etag)` with npm's ETag, and is then later handed that `etag` to ask only whether the document changed, answering `npmPackument(undefined, etag)` where npm says it hasn't.
- `tarball: (name, version, { signal }) => bytes`, gzipped, for the version assessed or the one compared with.

The managed server does both: its documents stay within the budget they all share, and its tarballs are read as the viewer loads them.
Without `tarball`, a tarball comes from upstream's `getTarball`, held to upstream's bounds (512 MiB).

With `keptOnly: true`, risk asks nothing of npm, OSV or GitHub but by those two, and an assessment that would is an `NpmRiskError` `not-kept`.
That is so of one whose advisories are past their hour, and of one that needs a tarball where no `tarball` is given.
A `packument` that asks npm only whether the document changed, and a `tarball` that refuses, then assess an unchanged package again for one small request.
The managed server's repository scan does so for each package whose result is over an hour old (`server-managed/npm-risk.ts` `npmRiskAsKept`).

## What it tells

- `findings`, each `{ id, severity, … }`, in the order a reviewer reads them.
  First, with or without `oldVersion`:
  - `malware`, critical (`npm/malware.js`), where either of these holds:
    - npm took the package down (`takenDown`), whatever version is asked: its latest version is npm's placeholder, a "security holding package" from `npm/security-holder` published by npm.
    - An advisory of malware names the version (`advisories`, each `{ id, url, title }`), as upstream tells it (its `malware`).
      npm's advisory counts where it has CWE-506 (embedded malicious code), whatever its title, or a title naming malware, as @solana/web3.js's GHSA-jcxm-7wvp-g6p5 does with CWE-200 alone.
      Where `osv` is on, OSV's records that npm's registry hasn't count too (upstream's `osv`), among them the malicious packages OpenSSF lists (`MAL-…`).
      For example, nx's malicious versions have no advisory of npm's, but OSV has MAL-2025-41443.
      An advisory of npm's that such a record names, by id or alias, is of malware too, whatever its title and CWEs.
      With `github`, the advisories the version's GitHub repository publishes count too (upstream's `repoAdvisories`), as a maintainer publishes one of a compromised version before GitHub reviews it into npm's; its listing is kept in `cache` as upstream keeps it (`github/advisories`), and where GitHub fails to give it, npm's count alone.

    npm removes every version it finds malware in.
    A removed version is told of by its malware alone: `removed: true`, its `published` from npm's `time`, and no files or dependencies.
    A removed version with no malware told of is `version-not-found`, like a version npm never had.

  Then, with or without `oldVersion`, come what npm says of the version and what the version holds (`npm/held.js`).
  The npm Overview and Compare flag these alike, because no change hides any of them:
  - `deprecated`
  - `held-install-scripts`: the scripts npm runs as it installs the version (`npm/install-scripts.js`).
    `scripts` are its own, `[script, command]` each, as npm's document lists them, with the `node-gyp rebuild` npm runs for a `binding.gyp` where there is no `preinstall` or `install`.
    `bundled` are those of the packages it bundles, `{ path, script, command }` each by the bundled package's directory, read from the `package.json` under `node_modules/` in its tarball.
    npm runs a bundled package's install scripts with the version's own, and no registry lists them.
  - `held-unlisted-scripts`, red: the install scripts the tarball's own `package.json` holds that npm's document lists otherwise or not at all (`scripts`), with what the document lists for the same hooks (`listed`).
    An install from a lockfile, pnpm and Yarn run the tarball's, whatever the document says, so a document saying less hides what runs.
    Both sides take the `node-gyp rebuild` for a `binding.gyp` first, and a leading `node_modules/.bin/`, which npm drops as it publishes, is no difference.
  - what its code does beyond itself, orange, a finding for each (`files/runs-code.js` `CODE_FINDINGS`):
    - `held-runs-code`: running a string as code, or another program. Most of it is ordinary.
    - `held-credentials`, `held-whole-env`, `held-publish`, `held-shell` and `held-persistence`: what an attack does with that.
      Each counts apart, because code that does several is worse than code that does one.
  - `held-exfiltration` (red), `held-remote` (orange), `held-ip-lookup` (yellow), `held-obfuscated`
  - `held-invisible`: files with enough invisible characters to hide code or text (`files/readability.js` `npmHiddenCharacters`), `found` how many.
    What hides code so writes each byte, or bit, as one character no viewer draws.
    16 are enough, or 256 where they are all emoji's own selectors (VS15, VS16), as a list of emoji can hold dozens of those.
  - `held-symlinks`: each symlink and its target, red where one points out of the package, else orange, as Yarn installs them (npm and pnpm skip them).
  - `held-non-registry-deps` and `held-unused-deps` for its dependencies, flagged against none
  - `too-new`
  - `popularity`: red where the package is unpopular, else orange.
    One npm counts no download of is unpopular too (`uncounted`), as a package is until the day after it was first published.
    A private package's name (`osv: false`) is not told so, because npm counts none of any.
    It is yellow at most, whatever its tier, in two cases.
    The first is where an account known to publish one of npm's most downloaded packages published the version (`known`), because few download a new package such an account starts.
    The second is where the version was published with provenance and the package is in a known scope (`known` with its `scope`).
    Many packages are published by a CI that names no account, and a stolen token alone publishes no provenance.
    A known scope is one of those packages' scopes (`@preventive/publishers/npm-scopes.js`), or a known account's own scope, `@` and its name (with its `account` too), where only its owner publishes.

  Against `oldVersion`, what changed is folded into what the version holds, never lowering it (`npm/combined.js`).
  Each held finding takes the more severe of its own severity and its change's.
  What the change brought is marked (`added`).
  A moved file is told against its old one (`npm/diff.js`), one removed and one added.
  The two are paired by content, as `git diff -M` pairs them, or by name but for its hash where a build names a file by its content (`assets/index-CyWAfh-p.js`).
  What only a change tells is added:
  - `publisher`: each account's standing on the package (`wasStanding`, `nowStanding`), as described above.
    It is yellow where the new publisher is a known account or one of the package's maintainers, red where a known account gave way to one new to the package, and orange otherwise.
    It is one level lower in a major release (a higher major number, or a higher minor for 0.x), as when a package changes hands with a rewrite.
  - `provenance-lost`
  - `trusted-publisher-lost`, red: an account (`now`) published the version, where a trusted publisher (`was`, a CI npm trusts by OIDC) published `oldVersion`.
    A trusted publisher has no token to steal, so a stolen one publishes as an account.
    It is told only where `provenance-lost` isn't, as one event would otherwise count twice.
  - `held-install-scripts`: the scripts added or changed (`flagged`), and what ran before (`was`); a bundled package's new or changed script is marked (`added`, with its `was`).
    The commands new to its gyp files are told too (`gyp`, `{ path, command }` each): node-gyp runs a gyp file's command expansions and actions as it builds, so a command moved from `package.json` into `binding.gyp` runs all the same.
    Every `.gyp` and `.gypi` file counts, as one includes another, where the version runs any install script.
    What every addon asks node of a dependency is no such command (`node -p "require('node-addon-api').include"`, `node -e "require('nan')"`, `pkg-config`), but a file of the package's own it requires is.
    The finding is red where any script added or changed runs something other than a known native build, or a gyp command is new; orange where each is a known native build (`npm/install-scripts.js` `npmNativeBuild`).
    A known native build is node-gyp's own steps, `node-gyp-build`, `prebuild-install`, `node-pre-gyp install` or `cmake-js`, alone or chained by `||` and `&&`, with plain options and `|| exit 0` or `|| true`.
    An option naming a path or a URL is not plain (`--python=./x`, `--download https://…`).
    It is one level lower in a major release (`major`), as a rewrite brings its own setup.
  - `held-non-registry-deps`, `held-unused-deps`: the new ones (`added`), and a spec's earlier value (`was`).
  - `held-unused-deps` is graded fresh, each dependency by its package as `dependencies` tells it (`npm/new-dependency.js` `npmUnusedDependencySeverity`).
    The finding takes its most severe dependency's grade:
    - Yellow: one kept from `oldVersion`, because that version held it.
    - Red: a new one whose package was first published since `oldVersion` (plain-crypto-js to axios 1.14.1, and the `@tanstack/setup` and `@antv/setup` packages to theirs).
      It is orange for a sibling (`sibling`, described under `new-deps` below), as `@fluojs/diagnostics` is to `@fluojs/email`.
    - Red: a new one where the version its spec installs was published since `oldVersion`, has install scripts and isn't its package's latest.
      That version is `installs`, `{ version, latest, published, scripts, new }`, as npm picks it: a tag the spec names, else `latest` where that satisfies it, else the highest, preferring one not deprecated.
      This catches an old package's old major line given a release to run install scripts, but not a package still releasing its latest.
    - Orange: one where that version has install scripts, because installing an unused dependency runs them and nothing else.
    - Orange: one whose package npm has for no one (`missing`), as when it was unpublished or taken down, whatever downloads npm still counts.
    - Yellow: one among npm's top 20,000, as a dependency named for another's peer or by a tool's config is (react, typescript, eslint).
    - Orange: any other, as is one whose package isn't told.

    A version alone is graded the same way, each dependency by its package.
    lodash and Babel's own presets (`@babel/preset-*`), where npm installs that package from its registry, are told all the same, as notices.
    They count nothing toward the score and are not looked up as unused (`npm/dependencies.js` `npmUnusedDependencyCounted`).
    Packages keep naming lodash after their code stops importing it, and a config names a preset by a string.
    Each dependency carries its `severity`, its `tier` and `level`, its package's `created` and `gap`, and `installs`, where told.
  - `new-deps`: the dependencies new since `oldVersion` whose packages call for a look, whether or not anything imports them (`npm/new-dependency.js` `npmNewDependencySeverity`).
    npm installs a dependency and runs its install scripts whatever the code does with it, and one `require` makes its code run with the package's.
    New means added under any kind, a peer too (npm 7 and later and pnpm install peers), or kept by name while its spec now installs another registry package (`"crypto-js": "npm:plain-crypto-js@^4.2.1"`, with the spec before as `was`).
    One that `held-unused-deps` grades is told there alone.
    It is graded fresh, as `held-unused-deps` is, and the finding takes its most severe dependency's grade:
    - Red: its package was first published since `oldVersion`, and under 90 days before the version came out.
      An attack's package is hours or days old; one out 90 days or more is orange, as a release years after `oldVersion` may take up a package a year old.
    - Red: the version its spec installs was published since `oldVersion`, has install scripts and isn't its package's latest.
    - Orange: npm has its package for no one (`missing`).
    - Orange: the version its spec installs has install scripts, and its package is past npm's top 20,000 or has no downloads counted.
    - Any other is not listed, and with none listed there is no finding.

    A sibling is graded one level lower where its package is new or missing (`sibling`), because a monorepo adds packages to its own scope all the time.
    A sibling is a dependency whose registry package is in the scope of the package assessed, or in the scope of a dependency `oldVersion` already had (a platform's `@esbuild/…` to esbuild), and whose installed version runs no install scripts.
    It is not passed over, because whoever can publish a package can often publish in its scope.
    Each dependency carries what an unused one does.
  - `held-runs-code`: red where a kind of code is new to a file and no file of `oldVersion` had it.
    It stays orange, though marked, where some other file of `oldVersion` did, as when a command-line tool gains a command.
  - `held-credentials`, `held-whole-env`, `held-publish`, `held-shell`, `held-persistence`: red where a kind is new to a file.
  - `held-exfiltration`, `held-remote`, `held-ip-lookup`: one level higher where a file names a service under the tag anew (`files/hosts.js`), so red, red and orange.
  - `held-obfuscated`: red where a file's fingerprint is new.
  - `held-invisible`: red where a file had none, or too few to hide anything.
  - `large-code`, `now-unreadable`.
    `now-unreadable` is orange where each such file's source map was rebuilt with it (its last line names its map, and the `.map` beside it is new or changed), or in a major release; else it is red.
  - `binary-code`: a JavaScript or TypeScript file (a declaration file too) added or changed that isn't text (not UTF-8, or holding a NUL), where the old version's file wasn't one.
    No one can read it in review.
    Yet a UTF-16 file, marked by its byte order mark, runs as a browser's classic script or in Windows Script Host, and TypeScript reads it.
  - `new-hosts`, except for nine hosts where packages keep their code and docs (`npm/compare.js` `ALLOWED_HOSTS`: `github.com`, `lit.dev`, MDN, …).
    Each host is matched as written: `api.github.com` is still named, as is a repository `github.com` serves files or releases from (`github.com/owner/repo`).
- `files`: each file's stamps (`{ name, severity }`, as a list of files tags and orders them), and what was read of it:
  - how it reads (binary, minified, long lines, source maps, control and invisible characters, letters out of place in a word of another script, an obfuscator's fingerprint)
  - what its code runs beyond itself: eval and its kin, child_process, credentials, the whole environment, publishing, shell commands fetching or handing off code, and places code runs from again later.
    Credentials are a credential file's path (`.npmrc`, `.ssh`, `.aws`), a token's name where it is read (`NPM_TOKEN`, `GITHUB_TOKEN`), `gh auth token`, the cloud's instance metadata endpoint (`169.254.169.254`, `metadata.google.internal`), the GitHub Actions runner's process (`Runner.Worker`), another process's memory (`/proc/<pid>/mem`) and trufflehog.
    A shell script (`.sh`, `.bat`, `.ps1` …) is read whole for its shell commands, places and the credentials a command reaches for (all but files, tokens and the metadata endpoint).
    So is each command an install runs of a file (`files/install-commands.js`), by the line it is on, and the code it hands `node -e` or `-p` is read as JavaScript.
    Those commands are the install scripts of the version's own `package.json` or a bundled package's, and a gyp file's command expansions (`<!(…)`, `<!@(…)`) and `action` lists.
    A `package.json` anywhere else (a fixture, a template) is run by no install and is not read.
  - the services it names that malicious packages send what they take to, fetch what they run from, or look the machine up with, under three tags:
    - Exfiltration: request catchers and out-of-band testing hosts, `critical`.
    - Remote: what could be fine, such as bot and webhook APIs, paste sites and file drops, tunnels, and Bun's install script, `high`.
    - IP lookup: `moderate`.
  - the hosts its code calls, and those the commands an install runs of it name

  A file that node runs as JavaScript, though its name says otherwise, is read as a script too (`npm/files.js` `npmLoadedScripts`).
  Its code, hosts and size (`Large`, `large-code`) are read as any script's.
  Prose and source maps are no longer passed over for it, but a stylesheet is still read as one.
  Where `oldVersion` held it but ran it as neither a script nor a shell's, what it holds is new, though not a character of it changed.
  Such files are:
  - A file an install's command runs by path (`node lib/data.txt`, `node -r ./hook.txt x.js`, past a `cd`), and one the code it hands `node -e` requires.
    A file it hands a shell (`sh setup`) is read as a shell script.
    So is one it runs by its path alone (`./setup`, `timeout 5 lib/setup`) that has no hashbang, as a shell then reads it; a hashbang says what does, and node's, Bun's, Deno's, tsx's or ts-node's makes a file a script wherever it is.
    One whose contents node or a shell is handed counts as one it runs: by a pipe (`cat lib/data.txt | node`), in place of a word (`eval "$(cat setup)"`, `sh <(cat setup)`) or as its input (`sh < setup`).
    Any word of a command so piped may be such a file, whatever the command, as many print one (`tail -n +2 setup | sh`).
    One copied, moved, linked or written to another name counts where that is run (`cp lib/data.txt run.js && node run.js`, `cat setup > run; sh run`), by another install script too, or where that is a script's name (`cp lib/data.txt index.js`), as something may run it later.
    A file in a directory so copied counts by where it was (`cp -r lib out && node out/data.txt`).
    A gyp file's commands count only where the version runs an install script, its own or a bundled package's, as nothing else builds it.
    What a command only prints, or takes as text or paths, is none (`echo node x.txt`, `cp -r . dist`), but where a pipe or a file may hand it on (`echo node x.txt | sh`).
    A command in brackets or backticks is read by itself (`(cd lib && node x.txt)`, `echo "$(node x.txt)"`), and what it prints may be run where it stands for a word.
    Quotes are read as a shell reads them: `echo '$(node x.txt)'` runs nothing, but `eval 'node x.txt'` and `echo 'node x.txt' | sh` do.
    A command risk doesn't know may run the one it is given, as a wrapper does (`xvfb-run node x.txt`), so that is read.
    Not followed: a path a command builds, a copy that code makes (`fs.copyFileSync`), a file for another interpreter (`python3 setup`) and a script run by name (`npm run setup`).
  - Text that a script of the version names by a relative path, written out whole as a string anywhere in its text, whatever takes it (`require(('./x.txt'))`, `module.require`, a template's `${…}`, a comment or another string too, as code can be written to have its tokens read wrong).
    A path through the package's own name counts too (`'<name>/x.txt'`).
    `require` runs any file but JSON and a native addon (`require('./data.txt')`, `require('./.npmignore')`, the `.gitignore` npm installs as that), and `import` runs one with no extension (`import('./payload')`).
    A path it takes is read as a URL (`%2E`, `?query`).
    Each file is found as Windows and macOS find it, telling neither case nor Unicode's normalization apart (`Payload.txt` for `payload.txt`).
    A file among them that isn't text is told as code that isn't text (`binary-code`), because node runs it decoded as UTF-8.
  - A directory's package.json `main`, where code requires the directory.
    A `\` in it is a separator too, as on Windows.
  - The package's own `main`, and what the `exports` and `imports` of its package.json files name, read as URLs too.
- `dependencies`: those added and changed, each with its flags (from elsewhere than the registry, imported by nothing).
  Against `oldVersion`, it also lists each dependency the version holds, flagged against none (`held`).
  An added dependency carries:
  - its package's tier by downloads, its latest two weeks left out
  - its last whole month's downloads, by what its tier goes by (`month`)
  - whether npm counts none of its downloads (`uncounted`)
  - where it is new since the version compared with, when it was first published
  - the version its spec installs and whether it runs install scripts (`installs`)

  The last two come from the package's document, which risk asks for in three cases: the package is past npm's top 20,000, nothing imports the dependency, or npm counts no download of it in the first week of the two to three months it tells of.
  The third is for a package registered weeks ahead and downloaded into the top since, because downloads are cheap to fake.
  A dependency kept by name whose spec now installs another package is asked of the same way.

  A version alone is flagged against none.

- `score` (`npm/score.js`): the version's risk as one number out of 100, so a reviewer can tell at a glance which versions to read first.
  Its findings stay what to read; the score only weighs them:
  - `malware` is 100, however old the version.
  - Otherwise each finding raises the score by its severity: `critical` 0.5, `high` 0.2, `moderate` 0.08, `low` 0.03, a `notice` none.
    The weights combine as independent chances do (`1 − Π(1 − weight)`), so each finding adds less the more there are, and none takes the score past 100.
    One red finding alone is 50, two red are 75, and a red one with two orange is 68.
    `too-new` counts for nothing, because the version's age is told below.
  - `popularity` raises the score of what else is found, and nothing alone, because most packages are downloaded little.
    It adds its weight's share of what the others leave: an unpopular package (0.5) with one red finding is 63, and with one orange 28.
  - Then the version's exposure lowers the score, by up to 90%.
    Exposure is how long the version has been out, from two weeks (none before, as an attack on the most downloaded package is new) to two years on a log scale.
    It is multiplied by how widely its package is downloaded now, by its tier: fully in the top 200, 95% to the top 1,000, 85% to 5,000, 65% to 20,000, 35% to 100,000, 10% past that or where npm counts none, and 25% where its downloads aren't known (a caller's own package, `popularity: false`).
    A version out for years among millions would have been found and pulled were it an attack.
    For example, progress@2.0.3, whose publisher changed from a known account to one new to it in 2018 (a red `publisher` finding), scores 7.
  - The result is `{ score, level, raised, lowered? }`:
    - `level` is named as the findings' severities are: `critical` from 75, `high` from 50, `moderate` from 25, else `low`.
    - `raised` lists the findings it counts, `{ id, severity }` each.
    - `lowered`, where exposure lowered it, is `{ days, tier, by }`: the days the version has been out, its package's tier (null past the last or where unknown), and the share taken off.

  The earlier evaluation scored each of its pairs as a reviewer would have seen it the hour it came out: no exposure, no deprecation made since, and its package's tier then.
  It was run when `popularity` still counted as any other finding and everything a file's code runs was one finding, and has not been run again since.
  Each version was compared with the version before it.
  The score tells the dataset's compromised versions apart from popular packages' latest releases:

  | Score | Compromised (1,240 of 1,259; 19 too large to assess) | Popular (989 of 990) |
  | --- | --- | --- |
  | 75 or more, critical | 87.4% | 0% |
  | 50 or more | 98.8% | 0.8% |
  | 25 or more | 99.4% | 2.2% |

  A compromised version outscores a popular one 99.9% of the time.
  The 15 it leaves under 50 call for a look by one or two orange findings alone: xrpl's new hosts, eslint-config-prettier's install script, and a dependency from elsewhere than npm's registry that nothing imports.
  Today, the 350 popular releases out over two years score 34 at most, and all but one are low.
  These figures predate `new-deps`, `held-unlisted-scripts` and the grading of an install script by what it runs, and were not measured again with them.

Severities, the most severe first: `critical` (red), `high` (orange), `moderate` (yellow), `low`, `notice`.

## GitHub Actions

`actions/` tells what calls for a look at a repository's GitHub Actions.
It covers the repository's workflows, the actions of its own they use, and every action and reusable workflow of another repository they name.
Each is read from its code and resolved on GitHub.
Only the managed server runs it, in a repository risk scan (`server-managed/repository-actions.ts`).
The results show on Manage → Risk's Actions tab (`ui/managed/repository-risk-actions.js`).

```js
import { keptSource, resolveAction, scanWorkflow, usesOfKey } from './risk/index.js'

// A workflow's own findings, and the references it makes, each with its line; `error`
// (`workflow-unreadable`, its `detail`) for one GitHub can't run.
const { uses, findings } = scanWorkflow('workflow', text, {
  owner: 'org', // whose repository it is: an unpinned `uses:` of the same owner's, as of GitHub's own, is yellow, another's orange
  lockfiles: [{ path: 'web/package-lock.json', names: new Set(['eslint']), dev: new Set(['eslint']) }], // what npx runs of the project's own, by where its step runs, `dev` those an install omitting devDependencies leaves out
  actions: new Map([['.github/actions/setup', actionYml]]), // its own actions' metadata, for where they install its packages; else each anywhere
})

// A reference resolved on GitHub, its own code read in turn.
const resolved = await resolveAction(usesOfKey('actions/checkout@v4'), keptSource(source), { owner: 'org' })
```

`scanWorkflow('action', text)` reads an action's metadata (`action.yml`) the same way.

A step's `./` action is the repository's own, unless an earlier step of its job checked out another repository to its path (actions/checkout's `repository`, `ref` and `path`).
Then it is that repository's, a reference like any other: `uses: ./my-action` after a checkout of `org/my-action` at `master` to `my-action` is `org/my-action@master # checkout`, `unpinned`, and resolved on GitHub.
Its ref is resolved as checkout resolves it, not as a `uses:` is:
- A ref checkout looks for as a branch before a tag (`# checkout` in its key), where a `uses:` looks for a tag first; both there is still `ambiguous-ref`.
- `refs/heads/…` is a branch alone, and `refs/tags/…` a tag alone.
- A full commit is one in either case, and no `ref` is the default branch (`@HEAD`).

The repository's own, checked out to a path, has its `./` actions read from where they are in it.
A checkout that never runs (`if: false`) is passed over, and one with a condition holds only for a step of the same condition: for others, the checkout before it that always runs does.
Where an expression names the repository or the ref, a `./` action there is read as written, and a checkout to a path an expression names is passed over.

`source` is GitHub as the asker can read it (`index.d.ts` `ActionsSource`; the managed server's is `server-managed/github-actions.ts`).
`keptSource` keeps what `source` answers for as long as it is held, which is one scan.
On the managed server, what GitHub answers of a public repository is also kept for every scan, whoever's repositories name it (`server-managed/repository-actions.ts` `sharedSource`), because many repositories use the same few actions.
The repository, its tags and its branches are kept for an hour.
What GitHub answers of a commit (another commit in its history, a file at it) is kept for good.
A repository's advisories are kept for an hour, by the versions asked.
A resolved reference to a public repository is kept by its key for an hour.
YAML is read as GitHub reads it, by @preventive/lockfile's `parseYaml` with `workflow`.
A tag (`!!js/function` and all others), a merge key and tab indentation are refused (`workflow-unreadable`), and what it reads is plain data alone.

Each finding is `{ id, severity, line, … }`, where `line` is the file's line, counted from 1.
A finding in a resolved reference's own code also has the `file` it is in.

- Where an action comes from (`resolve.js`):
  - `repo-missing`: a repository GitHub has none of, red, because anyone who takes its owner's name can publish one.
    It is yellow where only the same owner's workflows name it, because it may only be one the asker can't read.
  - `repo-moved`: renamed or transferred, orange, because GitHub redirects the old name until someone takes it.
  - `repo-fork` and `repo-archived`: low.
- Its advisories (`resolve.js`), where `source` has `advisories`:
  - `advisory`: one per advisory, as upstream's `advisories` tells those of a `github` package, with its `advisory` id, `title`, `url` and the `versions` it affects.
    That is the repository's own published advisories, and OSV's records of it as an Action, which GitHub reviews under the Action (tj-actions/changed-files' GHSA-mrrh-fwg8-r2c3).
    It is red for malware, else as the advisory rates it, and yellow where it rates none.
  - The versions asked are the releases on the commit the reference runs (`v4.2.1`, not the `v4` that moves with it).
    Where no release is on it, a commit is asked by its tags, or as any release where no tag names it; a tag or a branch is asked as named, a moving tag as its whole line.
  - A repository not known public is asked as `internal`: of its own published advisories alone, its name sent to no other source.
  - `advisories-unavailable`: a notice, where GitHub or OSV didn't answer; the reference is resolved all the same, and on the managed server not kept, so the next scan asks again.
- A ref that is not a commit (`findings.js`, `resolve.js`):
  - `unpinned`: by a tag or a branch, orange; yellow for GitHub's own and the same owner's.
  - `short-sha`: orange, because GitHub also reads it as a branch or tag of that name.
  - `branch-ref`: orange.
  - `ambiguous-ref`: a tag and a branch of one name, orange.
  - `ref-missing`: yellow, because GitHub runs whichever is pushed first.
  - `not-version` (`latest`): yellow.
  - `tag-off-release`: a major or minor tag (`v4`) on a commit no release of its line is on, orange, as a tag moved by whoever took the repository would be.
  - `tag-off-branch`: a tag whose commit is on none of its branches, low.
  - `outdated`: an older major line than the latest release, low.
- A commit:
  - `imposter-commit`: in the history of none of the repository's branches and releases, red, because GitHub serves a fork's commit under the name of the repository it forked.
    Risk looks in its default branch, each major line's latest release and every other branch GitHub lists (100), each commit once.
    Where the repository has more, the finding is `unverified-commit`, orange.
  - `commit-missing`: orange.
  - `untagged-commit`: no release, yellow.
  - `comment-mismatch`: the version a comment beside it names (`# v4.1.1`) is not one of its tags nor in their line, nor a branch with the commit in its history, orange.
    A comment naming a branch or a tag alone (`# main`, `# ratchet:owner/repo@main`) is held to it the same way: a tag of that name on the commit, or a branch of that name with the commit in its history.
    Such a name is read whole, `# v1/maintenance` not as `v1`, and matched exactly: only a version's `v` is optional (`# 1.1.0` holds by `v1.1.0`, `# main` not by `vmain`).
    So `@sha # main` holds where main has the commit, and `@sha # v4` where v4 is a branch that has it, not a tag.
    A word that names no branch and no tag of the repository is a note, held to nothing.
  - A commit's key holds its comment (`owner/repo@sha # v4.1.1`, `owner/repo@sha # main`).
- What a step runs past a pin (`scripts/`), in a workflow and in each action alike:
  - `fetched-package`: a package fetched as it resolves now, orange.
    It is yellow where a version or a variable names the package, and a notice for pip, setuptools and wheel.
    A Go module by its version, and a crate by its version built `--locked`, get none.
    npx, `npm exec`, bunx and `bun x` get none where a lockfile at or above the step's directory locks the package (by its name, or by the package giving the program, typescript for `tsc`) and an install ran before.
    That install ran there or above (`--prefix`, `-C`, `--dir` or `--cwd` naming where), and was not a global one.
    For a package only devDependencies need, it was not one leaving devDependencies out (`--omit=dev`, or `NODE_ENV` production set by the step's, job's or workflow's `env`, by `export` or by the command's own).
    An install in a directory an expression names counts for that same directory alone, where only lockfiles at the root count.
    An action that installs counts as an install too: one whose name says it installs (`bahmutov/npm-install`), cypress-io/github-action, pnpm/action-setup's `run_install`, or one of the repository's own whose steps install or use another of its own that does.
    In another repository's action, an install that ran before is enough.
  - `unlocked-install`: an install resolving anew (`npm install`, `pnpm install --no-frozen-lockfile`), yellow; low for Yarn's and Bun's.
  - `remote-script`: a script fetched and run (`curl … | sh`, `bash <(curl …)`, `iex (irm …)`, or saved and then run, as a script or by an option that loads it (`node -r`)), orange.
    Data piped to an interpreter's own code or script (`curl … | python -c '…'`) is not one.
  - `unpinned-image`: an image by a tag (`docker://`, `container:`, `services:`, `docker run`, a Dockerfile's `FROM`), yellow; orange with no tag or `latest`.
  - `clone`: low.
- What else runs code no one expected:
  - `script-injection`: an expression anyone can write (a title, a body, a branch's name, a commit's message, a fork's description) in a script, orange.
    It also covers such an expression handed to an input of another owner's reusable workflow, or to an input that an action or reusable workflow of the repository's own writes into a script.
    It is red where the workflow runs with its secrets for anyone (`pull_request_target`, `workflow_run`, `issue_comment`, …).
  - `pwn-request`: such a workflow checking out the pull request's code (its head's commit or branch, or the fork's repository), red.
  - `untrusted-artifact`: a workflow on `workflow_run` taking its artifacts, orange.
  - `secrets-inherited`: another owner's reusable workflow handed every secret, orange.
  - `hosts`: the services a script names, by `files/hosts.js`'s tags.
  - `deprecated-runtime`, `invalid-uses`: low.
  - `action-missing`: no action.yml where a reference names one, yellow.

A reference's own code is what it runs: a composite action's steps, a reusable workflow's jobs, or a Docker action's Dockerfile.
Each is read as a workflow is, and each reference it makes is resolved in turn, up to 4 deep and 1,000 per scan.
A reusable workflow's `./` and `$/` references resolve at its own commit.
For a JavaScript action, only its runtime is read.
A shell's command line (`bash -c '…'`, a Dockerfile's `RUN ["sh", "-c", "…"]`) and a Dockerfile's heredoc (`RUN <<EOF`) are read as the script's own.
This is a quick read, not a shell's parse.
A command built as the script runs (`$x install`, `eval "$cmd"`), or a package an action's JavaScript fetches, goes unseen.

## Inside

- `files/`: one file's readers.
  - `script.js`: JavaScript's and CSS's tokens.
  - `characters.js`: controls, invisible characters and words of mixed scripts.
  - `readability.js`
  - `runs-code.js`
  - `install-commands.js`: the commands an install runs of a `package.json` or a gyp file.
  - `shell-commands.js`: the files such a command runs, and the code it hands node; `copies.js`: those it runs under a name it gave them.
  - `hosts.js`
  - `stamps.js`: all of a file's stamps.
- `npm/`: a version's and a pair's findings.
  - `specs.js`, `dependencies.js`, `install-scripts.js`, `downloads.js`, `release.js`, `new-dependency.js`
  - `old-version.js`: the version compared with, where risk picks it.
  - `combined.js`: what a version holds, with what changed folded in.
  - `compare.js`: a pair's findings; `held.js`: a version's own.
  - `files.js`: each file read once per version.
  - `diff.js`: renames, as Compare pairs them, and a build's content-hashed files by their names.
  - `malware.js`: what tells of malware: npm's takedown and its advisories.
  - `score.js`: the risk score, from the findings and the version's exposure.
  - `manifest.js`, `tarball.js`, `registry.js`, `assess.js`
- `actions/`: a repository's GitHub Actions.
  - `uses.js`: what a `uses:` names, its pin and its key.
  - `workflow.js`: a workflow or an action's metadata, read; `findings.js`: its findings.
  - `scripts/`: a script's commands (`shell.js`), what each fetches (`commands.js`, `packages.js`), graded (`grade.js`), with what anyone can write of an expression.
  - `resolve.js`: a reference resolved on GitHub, its tags as versions, its advisories and its Dockerfile read.

Each pure function takes a version as the viewer holds one (`{ kind: 'sourcemap', npm, json }`).
The exception is `held.js` `npmVersionFindings`, which takes what npm says of the version now: its deprecation, when it was published, and its package's downloads.
