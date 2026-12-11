# CLAUDE.md

gitlab-pipeline-chains is a local web page that shows GitLab pipeline trigger chains across repositories, like a TeamCity build chain. It runs on one machine for one user, with that user's GitLab token.

## Keep this file current

Every change to the code, the data model, the API, the tests or the commands must update this file in the same change. If you add a feature, a file, an endpoint, a watch type or a GitLab API quirk, write it here. If you remove or rename something, remove or rename it here. A change that leaves this file out of date is not finished.

## Rules

- Write all code, UI text, comments, error messages, test names and docs in English. The superpowers docs under `docs/superpowers/` are git-ignored and stay as they are.
- Use no runtime or dev dependencies. Use Node 26 built-ins only: `node:http`, `fetch`, `WebSocket`, `node:test`.
- Use ES modules (`"type": "module"`).
- Write the failing test first, watch it fail, then write the code (TDD).
- The app only reads from GitLab. It never retries, cancels or starts pipelines. Only `e2e/gitlab/setup.mjs` writes to GitLab.
- If the user asks for a commit or a push, do it. Otherwise do not commit or push.

## Commands

| Command | What it does |
|---|---|
| `npm start` | Starts the server on `http://localhost:3000` |
| `npm run dev` | Starts the server with `node --watch`. Changes in `server.js` and `src/` restart it. `public/` is read on each request. |
| `npm test` | Runs the unit tests in `test/` |
| `npm run test:ui` | Runs the UI tests in headless Chrome against a fake GitLab |
| `npm run test:ui:live` | Runs the UI tests against the gitlab.com test suites. Needs `GITLAB_TOKEN`. |
| `node e2e/gitlab/setup.mjs setup <suite>` | Creates or updates a GitLab test suite (`chains` or `refs`) |
| `node e2e/gitlab/setup.mjs run <suite> [project]` | Starts the pipelines of a suite, or only those of one project |

## Configuration

- `.env`: `GITLAB_TOKEN` (required, scope `read_api`), `GITLAB_URL` (default `https://gitlab.com`), `PORT` (default 3000), `WATCHES_PATH` (default `watches.json`).
- `watches.json`: the list of watched entries. It is git-ignored. The server reads it on every request, so manual edits work without a restart.
- The browser `localStorage` keeps only view settings: folded lanes, groups and subgroups (`collapsed:*`, `folded:*`), the refresh interval (`refreshSec`) and the sort mode (`sortMode`).

## Files

| File | Responsibility |
|---|---|
| `server.js` | Loads `.env`, builds the GitLab client and the app, and listens on 127.0.0.1 |
| `src/config.js` | Reads the configuration and makes sure that the token is set |
| `src/gitlab-url.js` | Parses pipeline, project and group links (including `/groups/...`) |
| `src/gitlab-client.js` | REST and GraphQL client with error classes, a 15 s timeout and `Retry-After` on 429 |
| `src/latest-pipeline.js` | Finds the latest pipeline of a watch: branch, tag or latest tag |
| `src/chain.js` | Builds the chain tree through GraphQL (`upstream`, `downstreamPipeline`) |
| `src/groups.js` | Expands a group watch into member lanes and caches project lists for 5 min |
| `src/branches.js` | Expands an active-branches lane into branch lanes, caches branch lists for 30 s and default branches for the process |
| `src/watches.js` | Reads `watches.json`, makes sure that every entry is valid, and writes the file atomically |
| `src/app.js` | HTTP routes, the shared chain cache, the rate limit pause and the write queue |
| `public/layout.js` | Pure functions used by the page and the tests: layout, summary, duplicates, group tree, sorting, search, durations |
| `public/app.js` | The page: rendering, refresh, picker, forms, folding, search and sort |
| `public/index.html`, `public/style.css` | Markup and styles |
| `test/` | Unit tests. `test/fixtures/pipelines.js` builds GraphQL-shaped pipelines and a fake client. |
| `e2e/ui/` | UI tests: `browser.js` (a Chrome driver over the DevTools protocol), `fixture-server.js` (the real app with a fake GitLab), `ui.spec.js`, `live.spec.js` |
| `e2e/gitlab/` | Test suites on gitlab.com: `chains/` and `refs/`, each with `suite.json` and CI templates |

## Data model: watches.json

```json
[
  { "id": "a1", "project": "group/app", "ref": { "type": "branch", "name": "main" } },
  { "id": "b2", "project": "group/app", "ref": { "type": "tag", "name": "v1.0.0" } },
  { "id": "c3", "project": "group/app", "ref": { "type": "latest-tag" } },
  { "id": "d4", "project": "group/app", "ref": { "type": "active-branches", "days": 3, "excluded": ["old"] } },
  { "id": "e5", "group": "top/sub", "ref": { "type": "latest-tag" },
    "overrides": { "top/sub/app": { "type": "branch", "name": "develop" } },
    "excluded": ["top/sub/legacy", "top/sub/old-subgroup"] }
]
```

- A group watch keeps only the path. Each refresh expands it into lanes, so new projects appear on their own. The ref of a member lane is `overrides[project]`, else the group `ref`, else the default branch.
- `excluded` in a group holds hidden projects and hidden subgroups. A subgroup path hides every project under it.
- Lane ids: a project watch uses its `id`. A group member uses `<groupId>:<projectPath>`. A branch lane uses `<baseId> <branch>`. Git refs cannot contain a space.

## HTTP API

| Route | Purpose |
|---|---|
| `GET /api/watches` | Raw `watches.json` |
| `POST /api/watches` `{ url, ref? }` | Adds a pipeline, project or group link. Returns `{ added, skipped }`. |
| `PATCH /api/watches/:id` `{ ref }` | Changes the ref of a lane. For a group member it writes `overrides`. |
| `DELETE /api/watches/:id` | Removes a watch. For a group member or subgroup path it adds to `excluded`. |
| `POST /api/watches/:id/show` | Removes a path from a group's `excluded` |
| `GET /api/watches/:id/refs?search=` | Branches and tags of a lane's project for the picker |
| `GET /api/chains[?fresh=1]` | `{ entries, groups, branchSets, rateLimitedUntil }`. `fresh=1` skips the cache and re-reads group and branch lists. |
| `POST /api/chains/:id/refresh` | Rebuilds one lane now and patches the cached list |

The server answers only requests with `Host` set to `localhost`, `127.0.0.1` or `[::1]`, and returns 403 otherwise (DNS rebinding). Changes to `watches.json` run one at a time and are written through a temporary file and a rename.

## GitLab facts this code depends on

- Only `trigger:` jobs and API calls with `CI_JOB_TOKEN` link pipelines (`upstream`/`downstreamPipeline`). A project trigger token gives `source: trigger` and no link.
- GraphQL returns `null` both for "no link" and for "no access". `source: pipeline` with a null `upstream` is shown as a hidden upstream stub. A successful bridge without a downstream is shown as a no-access stub.
- Bridge jobs have `webPath: null`. Their link comes from `detailedStatus.detailsPath`.
- The jobs query uses `retried: false` and is paged with `after`.
- `pipelines?scope=tags` and `scope=branches` return only the newest pipeline of each tag or branch.
- The latest tag comes from push events (`events?action=pushed`, `push_data.ref_type = tag`, `action = created`). Removed tags are skipped. Without events, the tag with the newest commit is used.
- A job named `pages` makes GitLab add a `pages:deploy` job. Do not use that name in test CI files.
- gitlab.com free plan: 100 API requests per minute per user (`burst_traffic_per_user_free_plan`). It is shared with `glab` and every other client of the token.
- CI jobs on gitlab.com need an identity-verified account.

## Server behavior

- `/api/chains` is computed once for all tabs and kept for 20 s. Lanes of one refresh share loaded pipelines.
- After a 429 the server stops calling GitLab until `Retry-After`. Lanes then show the last good data with the label "old data".
- Child pipelines of one node load in parallel. The walk up to the root, job pages and event pages load one after another.
- The chain walk stops at depth 10. A pipeline reached twice gets a `duplicate` stub.

## Page behavior

- Lanes: one per watch, or per group member, or per active branch. A lane header has the name, the ref picker ▾, a summary, collapse and hide or remove. Graph nodes have a ↻ that refreshes the whole chain of the lane.
- Groups are drawn as an indented tree of subgroups. Groups, subgroups and active-branches projects fold, and show a status summary.
- "collapse lanes" in the header turns the graphs of all drawn lanes into one-line rows. Groups stay open. "lanes ▴" / "lanes ▾" in a group, subgroup or active-branches header does the same for the lanes under it. "collapse" in those headers hides the lanes completely.
- Lanes whose chain starts at the same root pipeline are shown once. The kept lane is the one that watches the root project and lists the others ("also covers").
- Active branches: a project header, then a lane per branch. The default branch is always first.
- Sort modes: as added, newest first, problems first, name. Sorting works on each level of the tree.
- Search matches the project, ref, group and every pipeline in the chain. All words must match. Folds are ignored while searching.
- Refresh buttons are disabled while their request runs. The spinner and the faded graph appear only after 200 ms.
- Durations come from `startedAt`/`finishedAt`. Running ones count up every second on the page.

## Tests

- Unit tests cover every module in `src/` and `public/layout.js`.
- UI tests drive the real page. Check that a new UI test can fail: break the feature on purpose, run the test, then restore.
- Live UI tests expect the `chains` and `refs` suites set up and run once. One run costs about 40 API requests.
