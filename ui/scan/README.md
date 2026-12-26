# Shared Scans page

`deepview-scan-page` renders scan settings without owning app navigation or fetching a bundle catalogue.
Its host supplies:

- `source`: bundle, repository, and scan-history arrays
- `sourceLoading`: shows a loading state in Source until the host's catalogue arrives
- `loadBundle(bundle, signal)`: optional lazy loader for a bundle’s files and scopes
- `loadModels(signal)`: model catalogue loader
- `canRun`: host-controlled access gate (defaults to true for managed Scans)
- `loadReportSources(signal)`: separate Merge bundle/results and Link scope/report catalogues
- `selection`: initial `{ bundleId, repoId?, mode? }` selection, applied after the catalogue loads.
  `mode: 'dependencies'` opens Dependency alerts instead of Code.
- `scopeLabel`: Repository by default; local/E2E hosts use Workspace
- `createBundleHref(repoId)`: optional link for **Create a bundle** for the selected repository, or null for none
- `schedules`: optional; where given, a **Schedules** tab (`schedules.js`) for scan schedules.
  It is `{ list(signal), lockfiles(repoId, signal), save(input, id), setEnabled(id, enabled), remove(id) }`.
  Failures are `Error`s carrying the server's `code` and `status`.
  Managed Scans passes it to managers and admins; local/E2E passes none.
  See [Scheduled scans](../../doc/bundles.md#scheduled-scans).
- `hideHeading`: hides the visible page heading when the host already supplies navigation
- `navigation` slot: the host’s breadcrumb or Home button
- `access` slot: the host's optional access controls, above the scan options
- `before-run` slot: extra controls before Run scan

The host also supplies the outer page gutters.
Scope appears below the bundle selector when the bundle has named scopes.
When every scope is recognized, Scope uses one-click options ordered All files, metro, run, add, showing only the scopes the bundle has.
The selected option describes its contents to the left.
The run option says “Bundler and Node.js CLI” alongside metro, or “Node.js CLI” without it.
Custom scopes keep the dropdown.
Source filter starts collapsed and keeps the included file and package counts, size, and LoC visible in its summary.
An excluded package leaves out all its files, whose own checkboxes are then disabled.
Restarting a stopped scan restores its scope and Source filter.
Byte sizes use binary units (KiB, MiB, GiB).
Bundle pickers share the searchable selector and use the landing page's sourcemap and Stasis icons.

Code excludes entries whose format is `resource:base64` or `directory` before building any of these:

- its file and package counts
- its source size and LoC estimates
- Source filter
- the largest-files list
- the scan inputs

This uses format metadata from both fresh and cached bundles.
The bundle's archive size still describes the stored file.

The managed wrapper shares the Manage bundle catalogue and model transport.
Selecting a bundle fetches `/api/bundles/:id/metadata` through the shared in-memory cache.
File sizes, source-line counts, packages, formats and scopes come from server-generated metadata.
Scan setup does not download source contents or decode Brotli in the browser.
While the metadata loads, the Source stats show the catalogue's own size, file and LoC counts (the ones the bundle picker lists).
Packages appear once the metadata arrives.

The local/E2E wrapper lists saved bundles from browser storage.
It then uses the existing bundle metadata cache to load the selected bundle’s files, sizes, source-line counts, packages, and scopes.
LoC uses the same source-line counting as the bundle overview: non-blank lines, comments included, resources excluded.
Bundles appear under each workspace that contains them.
Bundles without workspace membership appear as Unattached.
Local scan history starts empty.

The bundle header shows Scan when the local/E2E service is available or the managed user has an `admin` or `manage` role.
It opens scan setup with that bundle and its repository or workspace selected.
For a bundle shared across workspaces, the workspace row clicked in the sidebar is kept.
Managed scan links include the bundle ID, so Back/Forward and reload keep the requested input.
An unavailable selection never silently switches to another bundle.
The managed Advisories tab's Validate button opens the same setup in Dependency alerts mode, and its link keeps that mode too.

With nothing requested or chosen, the first bundle in `source.bundles` is selected, with its repository or workspace.
That doesn't depend on whether `source` arrives before or after the element upgrades: nothing is selected until it does.
A refreshed `source` keeps the selected bundle with its scope and Source filter, or its repository when that bundle is gone.
Scans started on the page stay in Scan history.
A requested mode is applied once, so a mode picked while `source` loads is kept.
Reports modes use no bundle, so `loadBundle` isn't called, and no bundle error is shown, until another mode is picked.

## Schedules

The Schedules tab lists the reader's scan schedules.
Each row shows the schedule's cadence, its lockfiles and scans, and its next run in the reader's time zone.
Once it has run, a row also shows its last run's counts, with each lockfile's result in a tooltip (`resultLabel` in `schedule-format.js`).
A schedule someone else owns also shows its owner.
Rows have Pause or Resume and Delete; Edit appears only on the owner's own schedules.

The editor is built from Scans' own controls:

- `scan-mode-selector`, limited by its `modes` property to Code, Dependency alerts and Agentic;
- `scan-model-picker` with `scan-depth-toggle`, or `scan-regime-editor` for Advanced;
- the Agentic prompt rows.

A schedule can hold up to 8 scans, and only one is expanded at a time.
A new scan takes the previous scan's model.

`scan-schedule-lockfiles` lists every repository's `stasis.lock.json` files, 4 repositories at a time.
It groups them by repository, with a filter and a checkbox for all of a repository's lockfiles.
A repository with none is counted, not shown.
A lockfile without a `stasis.config.json` beside it is marked, as every run skips it.
Save stays disabled until the schedule is complete and within the server's limits; the footer says what is missing or over.
`schedule-format.js` converts between the editor's drafts and the server's `ScheduleInput` (common/managed/scan-schedule.ts).

## Reports and Advanced Code scans

Reports has two independent input flows.

**Merge** selects a bundle and its scan-server results, including results that have never been saved.
The managed stub server supplies examples at `/api/admin/scan-results`.
Local/E2E supplies an empty catalogue until result discovery is implemented.

**Link** selects saved reports by workspace or repository.
Workspaces are only available in local/E2E, using actual browser storage membership.
Managed uses visible reports with an assigned repository.
Both apply the report library's `isAppFinding` rule: a report must contain at least one application-layer finding.
Empty scopes are hidden, and a sole scope is selected automatically.
Choosing a scope selects all its reports, and users can deselect any of them.
Repository scopes have a + button to add more repositories, and remove buttons for extra rows.
The combined report list counts shared reports once.
Adding or replacing a repository selects newly available reports while keeping existing checkbox choices.
Removing a repository drops only reports outside the remaining repositories.
Restarts keep the selected repositories and report IDs, intersected with the current catalogue.
Existing single-repository restarts remain supported.
Rows show app-finding counts, excluding source-only findings, and deduplicated groups count once.
Future Link requests will contain a raw reports export, like workspace export, filtered to app findings only.
Export and submission are deliberately not connected yet.

The standard Code depth selector uses List/Isolate segments with icons and a sliding selection.
Its description switches between “Regular scan depth” and “Deeper search at ~10x the tokens spent” without changing the control's size.

Code's **Advanced** subtype edits one or more mode/model/effort/List-or-Isolate regimes.
Add regime copies the last row.
Duplicate tuples remain editable and are labeled.
Run scan stays disabled until all rows are unique and the catalogue is ready.
The last row cannot be removed.
Model or provider changes revalidate unsupported model and effort values without deleting rows.
Restarts keep the whole regime list.
Modes use three stacked, single-click options.
List/Isolate uses the shared depth selector stacked vertically, without a subtitle.
The angled duplicate badge is positioned outside the row's layout, so validation does not resize the row.
Remove controls sit in each row's top-right corner.

An **App model** disclosure sits below Add regime.
While all regimes agree, it follows their common model and effort and shows both values in its collapsed summary.
Differences reveal the controls, and users can also expand it manually.
An explicit app-model choice is independent of the scan regimes, stays valid against the current catalogue, and is kept when restarting a run.

Agentic accepts multiple prompts.
The header's + button adds a new agent prompt and focuses it.
Additional fields can be removed, but at least one field remains.
Restart restores the complete ordered prompt list.

## Local/E2E scan service

The shared Scans page is a bundle of its own, `ui/scan.js`, loaded the first time Scans opens on either host.
The local/E2E landing shows a Scan button when a runtime service is available:

- **E2E:** only discovery's `deepviewScanServer` field from `/api/config`
- **Local:** the development server's configuration, injected into its served HTML, or `http://127.0.0.1:3123/` when the page hostname is exactly `127.0.0.1`

`localhost` and other loopback addresses do not get the hostname fallback.
E2E never uses that fallback, even when opened on `127.0.0.1`.
The managed landing never gets this button.

`node --run serve` defaults to `http://127.0.0.1:3123/` and grants that origin through its served HTML CSP.
Override the dev service with:

```sh
DEEPVIEW_SCAN_SERVER=https://scan.example node --run serve
```

Production builds ignore `DEEPVIEW_SCAN_SERVER`, so the packaged `out/` stays the same for every deployment.
Configure the E2E server at **runtime**:

```sh
DEEPVIEW_SCAN_SERVER=https://scan.example node --run server
```

E2E defaults to an unset `deepviewScanServer` and a strict CSP.
When configured, it advertises the service through discovery, and adds only that service's origin to `connect-src` when serving HTML.
The policy is the same on every hostname.
A fronting static host (including the dev proxy when backed by E2E) must allow the scan-service origin advertised by the E2E server.

URL path prefixes are preserved in requests.
The discovered service URL is not persisted in the protocol cache; each page load discovers it again.

Local/E2E shows a built-in model catalogue before connecting, with Claude Opus 5.6 selected by default.
GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Terra, and GPT-6 Luna each include a Pro variant, shown as one family row with a Pro toggle in the selected model box.
No provider is selected initially.
Selecting a provider limits the catalogue:

- Anthropic: Claude models
- OpenAI: GPT models
- Moonshot: Kimi models
- OpenRouter: the full catalogue

Moonshot uses provider ID `moonshot`; its model IDs keep `moonshotai/`.
The current model is kept when available; otherwise the picker selects the first model in the filtered catalogue.
Before connecting, effort controls use preview values.
After connecting, models and effort limits come from the scan service.
Managed Scans continues to use its own model transport.

The local/E2E Access group contains a DeepView API Key and Connect button.
It also has a separate provider/token row, with icon segments for Anthropic, OpenAI, Moonshot, or OpenRouter.
The segments form two rows on narrow screens.
Connect requests `{server}/api/models` with the DeepView key as Bearer authentication, initially without a provider.
Managed keys return their model catalogue and hide the provider/token row.
Non-managed keys validate first, then request `?provider=...` for the selected provider and on each later provider change.
HTTP 401 disconnects with an unrecognized-key message.
Editing the DeepView key aborts in-flight requests and requires Connect again.
Late responses cannot restore an old connection or catalogue.
Run scan stays disabled until connected with a loaded catalogue.
Status appears in the Access header.
The previous model list stays visible while a replacement loads, starting with the built-in defaults.
Catalogue errors also leave the last choices in place, but access stays blocked until a request succeeds.
Advanced rows stay visible during catalogue refreshes.

Save appears on the right of that header when connected.
It stores one JSON object (`server`, `deepview`, `provider`, `token`) in `deepview.scan.access` through secure storage, encrypted when the passkey vault is enabled.
Forget stays visible whenever saved credentials exist, even after disconnecting or editing fields.
Forget removes the saved entry, clears all access fields, and disconnects.
Opening Scans restores credentials only for the same service URL, and connects automatically.
Later key edits still require pressing Connect again.
Unsaved credentials clear when leaving the page or when the discovered service changes.
The saved entry takes part in vault encryption migration and wiping.
Changing provider clears its token.
The isolated `scanServerRequest` transport omits cookies, rejects redirects, and never uses the managed preview identity.
Model discovery does not send provider tokens.

Typing or pasting a provider token automatically selects a provider by its prefix:

- `sk-ant-`: Anthropic
- `sk-or-v1-`: OpenRouter
- `sk-kimi-`: Moonshot
- `sk-proj-` / `sk-svcacct-`: OpenAI

Detection starts as soon as a complete identifying prefix is entered, keeps the token, and ignores surrounding whitespace.
Incomplete or unrecognized prefixes and generic `sk-` tokens leave the selection alone.
Prefix detection does not validate credentials.
It refreshes models only when already connected with a non-managed key and the detected provider changes.
Moonshot platform keys use the ambiguous `sk-` prefix and require manual selection.
The distinctive `sk-kimi-` prefix belongs to Kimi Code credentials.
Future connection support must route those to the Kimi Code endpoint, not the Moonshot platform endpoint ([Kimi's credential documentation](https://www.kimi.com/code/docs/en/third-party-tools/hermes.html)).

Scan execution and report saving keep the existing UI prototype behavior; they do not yet submit jobs or upload bundle contents to the service.
