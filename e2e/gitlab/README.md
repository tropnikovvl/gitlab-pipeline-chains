# GitLab test projects

`setup.mjs` creates private test projects on gitlab.com for UI tests of the viewer. Each suite lives in its own subgroup of `tropnikovvl-group`. All jobs run on GitLab.com shared runners (`saas-linux-small-amd64`) and finish in a few seconds.

## Suites

A suite is a folder with `suite.json` and `projects/<project>/` CI files. `suite.json` lists the projects, extra branches, tags, trigger tokens, and the pipelines that `run` starts.

### chains: `tropnikovvl-group/pipeline-chains-e2e`

| Project | Scenario |
|---|---|
| `backend` | Chain root. `trigger:` jobs fan out to `deploy` and `docs`. |
| `deploy` | Middle node. `apply-prod` fails, so the manual trigger to `notify` is skipped. |
| `docs` | Leaf, always green. |
| `notify` | Target of the skipped trigger and of the trigger-token call. |
| `monorepo` | Parent-child pipelines with `trigger: include`. |
| `frontend` | Tags `v1.0.0` and `v1.1.0`. `run` starts `v1.1.0`, then reruns `v1.0.0`. The latest tag must stay `v1.1.0`. |
| `legacy` | Starts `notify` with a project trigger token. GitLab does not link these pipelines. |

### refs: `tropnikovvl-group/pipeline-chains-refs`

Branches and tags across repositories. `run` starts `gateway` three times, once per ref.

| Run | What happens |
|---|---|
| `gateway` on `main` | Triggers `orders` main and `payments` main. Both trigger `notifications` main, so `notifications` gets two pipelines (a diamond). `payments` also has two child pipelines. |
| `gateway` on `feature/checkout` | Triggers `orders` on the same branch `feature/checkout`, and `payments` on `main` (a custom branch calls main). `orders` then triggers `notifications` on `feature/checkout`, a branch that does not exist there, so that trigger fails. |
| `gateway` on tag `v1.2.0` | Triggers `release` main (a tag calls a branch). `release` triggers `infra` on `release/1.x` (main calls a custom branch). |

The project `service` has six branches with different results, for the "all active branches" mode: `main` and `feature/ok` succeed, `feature/broken` fails, `feature/slow` runs for about 3 minutes, `feature/manual` waits for a manual job, and `hotfix/cancel` is canceled right after the start.

## Use

You need `glab` logged in to gitlab.com with access to `tropnikovvl-group`. The GitLab account must pass identity verification, or GitLab refuses to run CI jobs.

```
node e2e/gitlab/setup.mjs setup refs   # create the subgroup, projects, CI files, branches, tags
node e2e/gitlab/setup.mjs run refs     # start the pipelines of the suite
node e2e/gitlab/setup.mjs run refs service   # start only the pipelines of one project
```

Use `chains` or `refs` as the suite name. Both commands are safe to repeat. Setup starts no pipelines, because its commits carry `[skip ci]`. Set `E2E_PARENT_GROUP` to use another parent group.

Setup commits the CI files to `main` and to every branch in `suite.json`. Tags point at the `main` commit from the moment the tag was created, so a later CI change does not reach an existing tag. Before the commit to GitLab, the script replaces `__GROUP__` and `__GROUP_ENC__` with the subgroup path.
