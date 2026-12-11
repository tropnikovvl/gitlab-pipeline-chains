# GitLab test projects

`setup.mjs` creates private test projects in `tropnikovvl-group/pipeline-chains-e2e` on gitlab.com. UI tests of the viewer use them. All jobs run on GitLab.com shared runners (`saas-linux-small-amd64`) and finish in a few seconds.

| Project | Scenario |
|---|---|
| `backend` | Chain root. `trigger:` jobs fan out to `deploy` and `docs`. |
| `deploy` | Middle node. `apply-prod` fails, so the manual trigger to `notify` is skipped. |
| `docs` | Leaf, always green. |
| `notify` | Target of the skipped trigger and of the trigger-token call. |
| `monorepo` | Parent-child pipelines with `trigger: include`. |
| `frontend` | Tags `v1.0.0` and `v1.1.0`. `run` reruns `v1.0.0`, and the viewer must still pick `v1.1.0`. |
| `legacy` | Starts `notify` with a project trigger token. GitLab does not link these pipelines. |

## Use

You need `glab` logged in to gitlab.com with access to `tropnikovvl-group`. The GitLab account must pass identity verification, or GitLab refuses to run CI jobs.

```
node e2e/gitlab/setup.mjs setup   # create the group, projects, CI files, trigger token and tags
node e2e/gitlab/setup.mjs run     # start a new pipeline for every scenario
```

Both commands are safe to repeat. Set `E2E_PARENT_GROUP` and `E2E_SUBGROUP` to use another group. The CI files are in `projects/`. Before the commit to GitLab, the script replaces `__GROUP__` and `__GROUP_ENC__` with the group path.
