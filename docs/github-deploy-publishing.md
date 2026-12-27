# GitHub-owned image publishing

This repo keeps feature work and PR integration on Forgejo, but deployable Postiz images are published from GitHub after the release ref is mirrored there.

## Target flow

1. Work happens on Forgejo feature branches against `main`.
2. The review automation reviews each pull request. The separately privileged integrator then merges authorized pull requests to `main`; an approving review alone is not merge authorization.
3. `main` is mirrored to GitHub.
4. GitHub Actions runs the `Build` workflow for `main`.
5. After build succeeds, GitHub publishes immutable multi-arch image tags:
   - `ghcr.io/<github-owner>/postiz-app:sha-<full>`
   - `ghcr.io/<github-owner>/postiz-app:sha-<short>`
6. A manual promotion retags an already-published SHA image to `staging` or `prod`.
7. Deploy hosts pull only promoted tags. They must not build images during deploy.

## Reload after a merge

A merge to `main` triggers the GitHub image build and publish (steps 4 and 5). It does not rebuild or restart the running local stack, and it does not deploy a new image to any host.

- **Local stack:** Postiz is the optional `postiz` Compose profile in `juston-deploy-local`, built from this checkout. Run `make postiz-up` there to rebuild and restart it.
- **Deployed hosts:** they run promoted images only (steps 5 to 7 above). A merge to `main` does not change a running host until an image is promoted and deployed.

The earlier cron pair, `scripts/auto_integrate_dev_prs.py` and `scripts/reload_on_merge.sh`, is retired and removed. It merged into `dev/all-open-prs-preview`, a branch that no longer exists, and rebuilt a host-run Postiz under the `/home/dev` paths of the GCP dev VM. Its cron entries were installed only by that VM's startup template in `juston-deploy-dev`, and that environment is shut down.

## Upgrading the orchestrator to direct Node supervision

Recreate the Postiz container with the promoted image. Stop the old
container before starting the new one so the legacy `pnpm` launcher and
all its children retire together. A detached child can keep polling
Temporal and serving the health port after PM2 loses track of it.

Both the root and worker startup commands refuse to replace an existing
orchestrator registration. Do not delete that entry to bypass the check.
Use container recreation for upgrades. After migration, an operator can
restart the existing Node worker with `pm2 restart orchestrator`.

The PM2 launcher requires `process.execve` (Linux Node 22.15 or newer in
the 22.x series). The image uses Node 22.23.4. On each retry the launcher
loads the environment and replaces itself with the worker under the same
PID. This makes startup settings such as `NODE_EXTRA_CA_CERTS` available
when Node initializes TLS.

As with the previous `dotenv-cli` launcher, inherited values and values from
`.env` support variable expansion. For a literal dollar sign, pass `\$` to
the worker after any shell or Compose interpolation.

Verify that `pm2 describe orchestrator` shows one entry with a script path
ending in `apps/orchestrator/launch.cjs`. Check that `/health/status`
returns HTTP 200 on the configured worker port (default 3002) and confirm
that the assigned Temporal task queues have active pollers.

## Required GitHub configuration

- Packages write permission for GitHub Actions.
- Optional repository variable `IMAGE_NAME`; defaults to `postiz-app`.
- An ARM runner with label `ubuntu-24.04-arm` if multi-arch publishing stays enabled.

## Follow-up cutover checklist

- Mirror Forgejo `main` and promotion tags/refs to GitHub reliably.
- Update Terraform or deploy manifests to pull `ghcr.io/<github-owner>/postiz-app:staging` and `:prod`.
- Update host registry credentials so Docker can pull from GHCR.
- SSH to deploy hosts, verify `docker login ghcr.io`, pull the promoted image, restart Postiz, and check application health.
- Decide whether PR image publishing from `pull_request_target` is still needed; remove it if not required.
- Stop using `latest` as a deployment input. Deploy from `staging` or `prod` only.
