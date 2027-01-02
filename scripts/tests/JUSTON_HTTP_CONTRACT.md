# JustOn HTTP compatibility harness

Run this from a Postiz checkout with its locked Node dependencies available:

```bash
JUSTON_APP_PATH="$PWD/../juston-app" \
  python3 scripts/tests/run_juston_http_contract.py
```

The runner creates a randomly named Compose project with only disposable
PostgreSQL 17 and Redis 7 services. It binds both ports to loopback, sets
`DATABASE_URL` and `REDIS_URL` before Jest imports Postiz modules, applies the
release Prisma migrations to that database, and removes only that Compose
project and its volumes in `finally`. The Jest server binds the real Nest
`PublicApiModule` and `AdminApiModule` routes on an ephemeral loopback port,
uses Prisma repositories and token services, and installs the production
validation pipe and HTTP exception filters. It does not start the full
`AppModule` and its unrelated agent/chat/payment/Sentry or Temporal workers.
Use Node 22.24.0 and pnpm 10.34.5 on PATH. Run
`pnpm install --frozen-lockfile` in this checkout before starting the tests.
Python uses `uv run --frozen` against the supplied JustOn `uv.lock` and sets
`UV_PROJECT_ENVIRONMENT` to `runtime/juston-http-uv-env` inside this worktree.
An explicitly supplied environment is retained only when it is a prepared
environment under this worktree or the JustOn workspace `.agent` scratch tree;
for that environment the runner adds `--no-sync` so uv cannot replace or
reconcile its packages. Missing packages fail visibly. The shared app `.venv`
is never selected.

Jest 29 uses Node 22’s native module loader for the ESM packages listed
in [the shared test setup](jest-native.cjs). This loads the real packages,
including the sanitizer, file-type detection and the social provider SDKs.
The fake Telegram provider is an ephemeral loopback HTTP server. Its URL
generation and authentication responses are the provider OAuth boundary;
Postiz's enterprise setup, public URL route, completion controller, Prisma,
Redis, callback JWT signer, and credential sanitizer remain production code.
The callback test mounts JustOn's production onboarding router in a minimal
FastAPI app, with an in-memory SQLite database and the actual callback replay
consumer. It avoids the unrelated full-app lifespan. The callback fetch
transport strips only Postiz's SSRF dispatcher for the disposable loopback
JustOn receiver; the request crosses HTTP into the real route. Temporal is
separately replaced with a recorder as described below.

Python runs with `uv run --frozen --project "$JUSTON_APP_PATH"` and imports the real
`src.onboarding.postiz_admin` and `src.clients.postiz.PostizClient`. Current
coverage checks all registered provider capability entries, admin auth and
route placement, org and membership provisioning, exclusion of deleted
workspaces from admin listings and token issuance,
raw public token auth, scoped and empty integration scopes, ignored org-header
overrides, credential-safe integration health, history/window/status query
filters including date bounds, 101 authorized posts across two pages with
attachments, draft date changes in a named timezone, browser confirmation, and the HTTP
schedule/group-cancellation path. Tests also assert a real service revocation
over HTTP and the OAuth reconnect row-id/internalId distinction plus Redis
state. The callback case signs a disposable enterprise setup JWT, obtains the
OAuth URL through the actual JustOn client using an independent state, fetches
authorization from the fake provider, and POSTs fake code/state to Postiz's
real completion route. It separately completes the enterprise-initiated state
that registered the callback URL. Assertions cover the same-row update, return
URL preservation, sanitized completion response, and failed OAuth state
replay. The actual callback JWT is delivered to the running JustOn app; JustOn
verifies it, records the JTI in disposable Redis, suppresses a duplicate
event, and returns 503 when production mode has no callback replay store.
Post listings retain actionable warnings for unconfirmed publications,
reconnects and rejected content while excluding private provider diagnostics.
The schedule case persists two linked rows, reschedules the group, records
both V113 workflow starts, cancels the group over HTTP, then checks the
database rows and a neighboring seed row.

## Deliberate current limits

- The schedule test calls Postiz's public HTTP create/delete routes with the
  same raw-token convention as JustOn. It persists a two-message group,
  confirms Temporal start intent, cancels the group, and verifies soft-deletion
  in Postgres plus an unaffected neighboring row. It does not invoke JustOn's
  queue orchestration endpoint or its SQLAlchemy cancellation wrapper.
- OAuth completion is proved over HTTP between local Postiz and JustOn servers
  using a fake provider and the loopback callback transport boundary. This is
  not browser OAuth automation and does not contact a vendor provider. The
  callback transport bypasses Postiz's SSRF dispatcher only for the disposable
  loopback JustOn receiver.
- Temporal is replaced with a recording test double. The harness asserts that
  Postiz requested a workflow start, but does not claim workflow execution or
  delivery. The separate [Temporal runtime proof](../../apps/orchestrator/test/temporal/README.md)
  exercises actual workflows, timeout handling and generated history replay.
- Empty integration scope intentionally pins current Postiz behavior: the API
  token service writes no scope rows for an empty list, which means org-wide
  access. Changing that behavior needs an explicit contract change.

Run the harness from the candidate checkout after changes to routing,
authentication, schema or dependencies. Results from an older checkout do not
validate the current candidate.
