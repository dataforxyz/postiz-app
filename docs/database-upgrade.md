# Postiz PostgreSQL upgrade

Use `pnpm run prisma-migrate-deploy` with the release's locked dependencies
and the intended database's `DATABASE_URL`. PM2 runs the same command before
starting services. It never records a baseline automatically. A populated
database without migration history needs the one-time check below before
its first start. Otherwise Prisma stops with `P3005`.

## Choose the starting point

| Database | First action |
| --- | --- |
| Empty database | Run `pnpm run prisma-migrate-deploy`. All three migrations run in order. |
| Existing Juston database with a successful bootstrap in `_prisma_migrations` | Back up and run the read-only preflight below. |
| Existing Juston database created with `db push` or historical SQL, with no migration history | Back up and run the preflight, then use `--baseline` only if the check reports missing history. |
| December schema upgrade already applied | Check the migration ledger and back up the database. Skip the bootstrap preflight and deploy the remaining domain-list migration. |
| All three migrations already applied | Skip the one-time preflight and verify the release schema below. |

## Prepare a populated database

1. Stop the old services and other writers, including workers that can create
   Mastra tables. Allow a maintenance window for table locks and index builds
   on posts, media and spans. Budget disk for seven Mastra indexes whose keys
   appear under both legacy and current names in the merged schema. Mastra
   checks the current names at startup. Measure downtime on a restored copy.
2. Take a consistent backup including the migration ledger if present. Restore
   it into a separate empty database and verify representative records and
   counts before proceeding. Keep the backup and previous release available.
3. Use a release source checkout with Git history containing `d603417f` for
   the preflight. The regular deploy command only needs the release files.
   Export `DATABASE_URL` for the intended database and schema. Use the direct
   PostgreSQL endpoint with migration privileges. Check the target before
   running any write command. Run the following from the repository root.

```sh
bash scripts/database-upgrade-preflight.sh
```

The preflight compares the actual schema against the fork at `d603417f`
and the historical SQL bootstrap. The latter lacks `Announcement`,
`AnnouncementColor`, `CreationMethod`, `Post.creationMethod` and its index.
The check accepts a single completed bootstrap with the original checksum.
It also checks for duplicate Mastra `(traceId, spanId)` pairs that would
prevent the new primary key.

**Only if the schema matches and the preflight reports no migration history**,
run the following once. This reruns the checks and records
`20260313_add_scoped_api_tokens` as applied with Prisma. It does not run the
bootstrap SQL or mark the new migration applied.

```sh
bash scripts/database-upgrade-preflight.sh --baseline
```

Stop on any other error. Investigate unexpected ledger entries, additional
Mastra objects, duplicate spans or schema differences on the restored copy.
Do not delete rows, run `db push`, reset the database or mark an unverified
migration applied. Prisma compares the objects it models. Review any
independently managed triggers, views and extensions separately.

### Known drift from `@mastra/pg@1.12.0` runtime initialization

If the previous `d603417f` deployment ever initialized `@mastra/pg@1.12.0`
storage (e.g., via agent or MCP storage init), `@mastra/pg` creates 27
additional `mastra_*` tables and adds columns to `mastra_ai_spans` (such as
`entityId`) and `mastra_scorers` outside Prisma's `d603417f` schema. In that
state `database-upgrade-preflight.sh` stops with `Unknown schema` and
`20261231000000_upstream_schema_upgrade` fails cleanly because those objects
already exist.

If you hit that exact drift on a backed-up database with all old services and
workers stopped:

1. Inspect the 27 unmodeled `mastra_*` tables on the restored backup to confirm
   they contain no data you need to preserve (the previous `pm2-run` script
   already dropped them on restart via `prisma db push`).
2. Verify the schema diff against `d603417f`'s `schema.prisma` contains only
   those known `@mastra/pg@1.12.0` objects, then align the database back to
   `d603417f`'s schema using a checkout of `d603417f`'s `schema.prisma`
   (`pnpm exec prisma db push --skip-generate --accept-data-loss --schema <d603417f-schema>`).
3. Re-run `bash scripts/database-upgrade-preflight.sh` (with `--baseline` only
   if it reports missing migration history) and confirm it passes before
   deploying the release migrations below.

## Deploy and verify

With the checks complete and writers still stopped, run the release migration
and verify its result. Run each command only after the previous one succeeds.

```sh
schema=libraries/nestjs-libraries/src/database/prisma/schema.prisma
pnpm run prisma-migrate-deploy
pnpm exec prisma migrate status --schema "$schema"
pnpm exec prisma migrate diff --from-schema-datasource "$schema" \
  --to-schema-datamodel "$schema" --exit-code
```

Expect an up-to-date ledger and an empty diff (exit code 0). Repeat deployment
should report no pending migrations. Compare counts and sample values with
the backup, including organization membership, scoped tokens, disabled
channels, scheduled dates, release IDs, OAuth grants and media paths. Start
the new services only after these checks pass.

`20261231000000_upstream_schema_upgrade` preserves the scoped token tables.
It adds the missing fork objects on the historical SQL path, adds upstream
tables and fields, replaces two foreign keys to allow nullable references,
and retires obsolete non-unique indexes. Its DDL runs as one PostgreSQL
statement. Failure rolls back that statement, but Prisma can record a failed
attempt. Inspect `_prisma_migrations` and the actual schema before retrying.
There is no automatic down migration.

`20270101000000_blocked_email_domains` adds an empty `BlockedEmailDomain`
table with a unique index on the domain. The API checks this table on sign-in
and during authenticated requests. Apply the migration before starting the
new API. Review any `BLOCKED_EMAIL_DOMAINS` values before cutover. They now
apply to existing signed-in users as well as new registrations. Super admins
retain access so they can maintain the list.

## Activate workers and plan rollback

Before cutover, record the Temporal namespace, active schedules, running
workflow and run IDs, queued post IDs and provider release IDs alongside the
backup. Stop old pollers on every host, including workers assigned individual
queues. Preserve the namespace and histories. New schedules start
`postWorkflowV113`. The new worker still serves the older definitions, but
the previous worker only understands post workflows through V105.

Start the new workers on the migrated database before reopening scheduling.
Verify `/health/status`, workflow pollers on `main` and activity pollers on
all assigned provider and email queues. Verify the backend and a disposable
future schedule, then cancel it before admitting traffic. Keep automated recovery stopped
until the queue and database agree.

- **Before activation** with no new work accepted, restore the verified
  backup to a separate database, check schema and data, and switch the
  previous release to it. Verify the namespace still matches the backup
  before resuming pollers and writers.
- **After activation** stop traffic, recovery jobs, writers and pollers.
  Preserve the current database and Temporal state as well as the original
  backup. Prefer a forward fix. For rollback, first inventory newer
  workflows, repeat children, signals, posts edited after the backup and
  in-flight provider submissions. Reconcile publication status and external
  release IDs with the provider before re-queuing anything. Never replay an
  uncertain submission as an unpublished post. Resolve or drain newer
  executions with a compatible worker and matching database. Verify no
  incompatible workflow remains assigned to the previous worker. Restore
  and reconcile a separate database, then check its queued dates, states
  and timers against Temporal before restarting the previous release.
  A PostgreSQL restore alone cannot roll back Temporal or external posts.

## Rehearse on disposable data

```sh
bash scripts/database-upgrade-validation.sh
```

The test needs Docker, Git history and the repository's installed pnpm
dependencies. It binds a fresh `postgres:17-alpine` container to a random
loopback port and ignores application database credentials. Set
`POSTIZ_TEST_POSTGRES_IMAGE` to test another PostgreSQL image or a local
digest. It checks a clean install, populated SQL and schema-push databases
with and without migration history, a dump and restore, drift rejection,
failure rollback, all original row values, repeat deployment, final schema
equivalence and physical index definitions against a fresh database. The
script removes its container and temporary files on exit.
