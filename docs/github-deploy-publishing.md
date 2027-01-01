# Publishing and upgrading the Juston Postiz image

Forgejo (FGit) hosts the Juston fork and its pull requests. The deployment
images come from a separate GitHub mirror. Merging on FGit does not publish
an image, restart a stack or deploy a release.

## Publish a reviewed commit

1. Merge the approved change into FGit `main`. The FGit Sync Check confirms
   checkout only. Run the application tests and builds before merging.
2. Confirm that the intended **full merge SHA** is present in the Juston GitHub
   mirror. Mirroring is external to these workflows. GitHub's `Build` workflow
   runs for pull requests to `main`. It does not publish images.
3. Dispatch `Publish Image` in the mirror with that SHA as `source_ref`.
   The workflow resolves the commit once and checks out that same SHA for
   both amd64 and arm64. It creates multi-architecture manifests at
   `ghcr.io/<github-owner>/postiz-app:sha-<full>` and `:sha-<short>`.
   Verify the full SHA, both platforms and the manifest digest.
4. Promote the tested image with `Promote Image` using the full SHA and
   `staging` or `prod`. Pushing either promotion tag in the mirror also
   triggers promotion. Verify the promoted digest against the reviewed build.
5. Deploy hosts pull the promoted image. Before recreating a container,
   follow the [database and Temporal upgrade procedure](database-upgrade.md).
   The sample `docker-compose.yaml` defaults to the public upstream demo.
   Set `POSTIZ_IMAGE` explicitly to a verified Juston image for this fork.

The optional local Postiz profile in `juston-deploy-local` builds from the
checkout. Run `make postiz-up` there when a local rebuild is intended, after
checking the local database baseline. The old preview integrator and
reload-on-merge cron jobs are retired.

## Compatibility and opt-ins

- Use Node 22.24.0 and pnpm 10.34.5 with a frozen lockfile. The deployed
  image uses the same Node release as the GitHub build.
- Keep existing credentials, upload paths, token encryption settings and
  Temporal namespace intact when switching containers. Check local file
  serving with `UPLOAD_DIRECTORY` and `NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY`.
- The fork keeps STANDARD at 400 posts per month. Re-enable intentionally
  disabled channels individually after a plan change. Account deletion,
  public super-admin access and UTM tracking each require a separate opt-in.
  Configure attribution, ad pixels, billing and analytics only when intended.
- YouTube uploads keep their existing permissions by default. To enable
  comments, set `ENABLE_YOUTUBE_COMMENTS=true` on the frontend, backend and
  worker, then reconnect the intended channels to grant `youtube.force-ssl`.
- `ENABLE_SELF_SERVICE_ACCOUNT_DELETION` also gates administrator-assisted
  purge of previously deleted accounts. Leave this off unless the operators
  intend to remove stored content and payment methods. Keep the API and
  workers consistent. Review ownership and billing, test on disposable data
  and confirm the deletion workflow finishes before retiring its worker.
- Review `BLOCKED_EMAIL_DOMAINS` before upgrading. It now affects existing
  non-admin sessions, including subdomains. The database-backed list on
  the super-admin page is combined with the environment setting.
- Legacy Veo 3 and `KIEAI_API_KEY` are no longer supported. Seedance requires
  both `ENABLE_SEEDANCE=true` and `EVOLINK_API_KEY`. The image slides renderer
  now uses Cloudflare storage and RunPod in place of Transloadit and also
  requires ElevenLabs, OpenAI and FAL. Check unfinished media jobs before
  switching. Clipping requires `ENABLE_CLIPPING=true` and the credentials
  and endpoints in `../.env.example`.
- Clients using the retired `POST /media/save-media` route must switch to
  the supported upload flow. Juston's agent media sign-in remains available.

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
the 22.x series). The image uses Node 22.24.0. On each retry the launcher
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
- Optional repository variable `IMAGE_NAME` defaults to `postiz-app`.
- An ARM runner with label `ubuntu-24.04-arm` if multi-arch publishing stays enabled.
