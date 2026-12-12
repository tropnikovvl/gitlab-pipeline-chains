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

### clones: `tropnikovvl-group/pipeline-chains-clones`

A deploy job clones another repository with `git clone`, so GitLab does not link the pipelines. The viewer shows it only with `CLONE_URL_VARIABLE=ORIGIN_CLONE_URL` in `.env`. Setup creates the group variable `ORIGIN_CLONE_URL` = `gitlab.com/<group>/configs.git`, allows the job token of `deployer` in `configs`, and allows pipeline variables in `deployer`.

| Run of `deployer` | What the deploy node shows |
|---|---|
| tag `v1.0.0` | `↳ configs · v1.0.0 @ <commit>`: the branch is the tag. |
| `main` with `RELEASE_REVISION=release-1` | `↳ configs · release-1 @ <commit>` and "⚠": after this pipeline, `run` commits `bump.txt` to `configs` `release-1`. |
| `feature/no-revision` | "branch unknown": no tag and no `RELEASE_REVISION`. The job clones the default branch. |
| `feature/manual-deploy` | "not cloned yet": the deploy job is manual. |
| `feature/missing-branch` with `RELEASE_REVISION=no-such-branch` | "branch not found": `git clone` fails. |

`run` first starts the `configs` pipelines, so the cloned commit has a pipeline status. Watch `deployer` with "latest tag" and "all active branches" to see all five cases.

### statuses: `tropnikovvl-group/pipeline-chains-statuses`

Three subgroups for the status summary in group and subgroup headers. Each project has one job on `main`, and its name is the pipeline result. Each subgroup also has `empty`, a project without a CI file and without pipelines.

| Subgroup | Projects | Header summary |
|---|---|---|
| `all-passed` | `success`, `empty` | `✓ all passed (1)` |
| `mixed` | `success`, `failed`, `running` (8 minutes), `canceled`, `manual`, `skipped`, `empty` | `1 passed`, `1 failed`, `1 running`, `1 canceled`, `1 skipped` |
| `quiet` | `success`, `manual`, `skipped`, `empty` | `1 passed`, `1 skipped` |

The `pipeline-chains-statuses` header shows `3 passed`, `1 failed`, `1 running`, `1 canceled`, `2 skipped`. The `running` count stays for about 8 minutes after `run`. After that, the `running` project shows `success`.

A project name in `suite.json` can hold subgroups, like `mixed/failed`. Setup creates the missing subgroups. A project without a folder under `projects/` gets no CI file. Setup turns Auto DevOps off in new projects, so such a project has no pipelines.

## Use

You need `glab` logged in to gitlab.com with access to `tropnikovvl-group`. The GitLab account must pass identity verification, or GitLab refuses to run CI jobs.

```
node e2e/gitlab/setup.mjs setup refs   # create the subgroup, projects, CI files, branches, tags
node e2e/gitlab/setup.mjs run refs     # start the pipelines of the suite
node e2e/gitlab/setup.mjs run refs service   # start only the pipelines of one project
```

Use `chains`, `refs`, `clones` or `statuses` as the suite name. Both commands are safe to repeat. Setup starts no pipelines, because its commits carry `[skip ci]`. Set `E2E_PARENT_GROUP` to use another parent group.

Setup commits the CI files to `main` and to every branch in `suite.json`. Tags point at the `main` commit from the moment the tag was created, so a later CI change does not reach an existing tag. Before the commit to GitLab, the script replaces `__GROUP__` and `__GROUP_ENC__` with the subgroup path.
