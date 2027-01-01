#!/usr/bin/env bash
set -euo pipefail

# Run only against databases in a fresh, loopback-bound PostgreSQL container.
cd "$(dirname "$0")/.."
unset DATABASE_URL
export CHECKPOINT_DISABLE=1 PRISMA_HIDE_UPDATE_MESSAGE=1
schema=libraries/nestjs-libraries/src/database/prisma/schema.prisma
bootstrap=20260313_add_scoped_api_tokens
upgrade=20261231000000_upstream_schema_upgrade
blocked_domains=20270101000000_blocked_email_domains
fork=d603417fdbf0df18c35568feecea14b39a3b6349
tmp="$(mktemp -d)"
container=
cleanup() {
  if [[ -n $container ]]; then docker rm -f "$container" >/dev/null; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# Only the old migration should be visible when seeding the historical ledger.
mkdir -p "$tmp/migrations/$bootstrap"
git show "$fork:$schema" > "$tmp/schema.prisma"
git show "$fork:${schema%/*}/migrations/$bootstrap/migration.sql" > "$tmp/migrations/$bootstrap/migration.sql"
cmp "$tmp/migrations/$bootstrap/migration.sql" "${schema%/*}/migrations/$bootstrap/migration.sql"

password="validation_only_$$${RANDOM}"
container="$(docker run -d --rm -p 127.0.0.1::5432 \
  -e POSTGRES_USER=postiz_test -e POSTGRES_PASSWORD="$password" -e POSTGRES_DB=postgres \
  "${POSTIZ_TEST_POSTGRES_IMAGE:-postgres:17-alpine}")"
for ((i=0; i<60; i++)); do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postiz_test -d postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$container" pg_isready -h 127.0.0.1 -U postiz_test -d postgres
address="$(docker port "$container" 5432/tcp)"
[[ $address =~ ^127\.0\.0\.1:[0-9]+$ ]] || { echo "Unexpected Docker address $address" >&2; exit 1; }
url() { printf 'postgresql://postiz_test:%s@%s/%s?schema=public' "$password" "$address" "$1"; }
sql() {
  local db=$1
  shift
  docker exec -i "$container" psql -XqAt -v ON_ERROR_STOP=1 -U postiz_test -d "$db" "$@"
}
run_prisma() {
  local db=$1
  shift
  DATABASE_URL="$(url "$db")" pnpm exec prisma "$@"
}
preflight() {
  local db=$1
  shift
  DATABASE_URL="$(url "$db")" bash scripts/database-upgrade-preflight.sh "$@"
}
deploy() { DATABASE_URL="$(url "$1")" pnpm run prisma-migrate-deploy; }
schema_diff() {
  run_prisma "$1" migrate diff --from-schema-datasource "$schema" \
    --to-schema-datamodel "${2:-$schema}" --exit-code
}
ledger() { sql "$1" -c 'SELECT * FROM "_prisma_migrations" ORDER BY migration_name, id'; }
indexes() {
  sql "$1" -c "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'
    AND tablename <> '_prisma_migrations' ORDER BY indexname"
}
expect_failure() {
  local reason=$1
  shift
  if "$@" > "$tmp/rejected.log" 2>&1 || ! grep -Fq "$reason" "$tmp/rejected.log"; then
    cat "$tmp/rejected.log" >&2
    echo "Expected rejection for $reason" >&2
    exit 1
  fi
  echo "Confirmed rejection for $reason"
}

deploy_twice() {
  local db=$1 before after applied
  deploy "$db"
  before="$(ledger "$db")"
  applied="$(sql "$db" -c 'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name')"
  [[ $applied == "$bootstrap"$'\n'"$upgrade"$'\n'"$blocked_domains" ]] || { echo "Unexpected ledger on $db" >&2; exit 1; }
  deploy "$db"
  after="$(ledger "$db")"
  [[ $before == "$after" ]] || { echo "Repeat deploy changed the ledger on $db" >&2; exit 1; }
  run_prisma "$db" migrate status --schema "$schema"
  schema_diff "$db"
  indexes "$db" | diff -u "$tmp/target.indexes" -
}

seed() {
  sql "$1" <<'SQL'
INSERT INTO "Organization" (id,name,"updatedAt") VALUES ('org','Keep','2026-01-01');
INSERT INTO "User" (id,email,"providerName",timezone,"updatedAt") VALUES ('user','keep@example.test','LOCAL',-360,'2026-01-01');
INSERT INTO "UserOrganization" (id,"userId","organizationId",role,"updatedAt") VALUES ('member','user','org','ADMIN','2026-01-01');
INSERT INTO "Integration" (id,"organizationId","internalId",name,"providerIdentifier",type,token,disabled,"updatedAt") VALUES
  ('allowed','org','channel_1','Connected','mastodon','mastodon','fake-token',false,'2026-01-01'),
  ('excluded','org','channel_2','Disabled','mastodon','mastodon','another-fake-token',true,'2026-01-01');
INSERT INTO "ApiToken" (id,name,"tokenHash",permissions,"organizationId") VALUES ('token','keep','hash_keep',ARRAY['read','write'],'org');
INSERT INTO "ApiTokenScope" (id,"apiTokenId","integrationId") VALUES ('scope','token','allowed');
INSERT INTO "Media" (id,name,path,"organizationId","fileSize",alt,"updatedAt") VALUES ('media','image.jpg','/test/image.jpg','org',1234,'Saved image',now());
INSERT INTO "Post" (id,"organizationId","integrationId",state,"publishDate",content,"group","releaseId","releaseURL",image,"updatedAt") VALUES
  ('scheduled','org','allowed','QUEUE','2035-03-01 16:30','scheduled post','group_1',NULL,NULL,'[{"id":"media"}]',now()),
  ('published','org','allowed','PUBLISHED','2026-02-01','published post','group_2','release_id','https://example.test/post',NULL,now());
INSERT INTO "Comments" (id,"organizationId","postId","userId",content,"updatedAt") VALUES ('comment','org','scheduled','user','saved',now());
INSERT INTO "OAuthApp" (id,name,"clientId","clientSecret","redirectUrl","organizationId","pictureId","updatedAt") VALUES ('app','Keep','client','test-secret','https://example.test/cb','org','media',now());
INSERT INTO "OAuthAuthorization" (id,"oauthAppId","userId","organizationId","accessToken","updatedAt") VALUES ('auth','app','user','org','dummy-access',now());
INSERT INTO "Subscription" (id,"organizationId","subscriptionTier",identifier,period,"totalChannels","updatedAt") VALUES ('sub','org','STANDARD','sub_test','MONTHLY',2,now());
INSERT INTO "Credits" (id,"organizationId",credits,"updatedAt") VALUES ('credits','org',2,now());
INSERT INTO "mastra_threads" (id,"resourceId",title,"createdAt","updatedAt") VALUES ('thread','resource','preserved thread',now(),now());
INSERT INTO "mastra_ai_spans" ("traceId","spanId",name,"spanType","startedAt","createdAt","isEvent",metadata) VALUES ('trace','span','Keep','test',now(),now(),false,'{"test":true}');
SQL
}

# Freeze the original column lists. Compare every original row, including IDs,
# timestamps, nulls, permissions and array values, while allowing new columns.
capture_rows() {
  sql "$1" > "$tmp/$1.select" <<'SQL'
SELECT format(
  'SELECT %L, jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)) FROM (SELECT %s FROM %I) r;',
  table_name, string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position), table_name)
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
GROUP BY table_name ORDER BY table_name;
SQL
  sql "$1" < "$tmp/$1.select" > "$tmp/$1.rows"
}
compare_rows() {
  sql "$1" < "$tmp/${2:-$1}.select" | diff -u "$tmp/${2:-$1}.rows" -
}
check_upgrade() {
  local db=$1
  capture_rows "$db"
  deploy_twice "$db"
  compare_rows "$db"
  sql "$db" <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Media" WHERE id='media' AND status='ready' AND "processingError" IS NULL)
    OR NOT EXISTS (SELECT 1 FROM "Post" WHERE id='published' AND "creationMethod"='UNKNOWN' AND "publishedAt" IS NULL AND "automationId" IS NULL AND "batchId" IS NULL)
    OR NOT EXISTS (SELECT 1 FROM "Subscription" WHERE id='sub' AND provider='stripe')
    OR NOT EXISTS (SELECT 1 FROM "Integration" WHERE id='allowed' AND scopes IS NULL)
    OR NOT EXISTS (SELECT 1 FROM "User" WHERE id='user' AND "sessionsValidAfter" IS NULL AND "deletedAt" IS NULL) THEN
    RAISE EXCEPTION 'Unexpected upgrade defaults';
  END IF;
END $$;
INSERT INTO "Comments" (id,content,"organizationId","postId","parentId","updatedAt") VALUES ('reply','anonymous reply','org','scheduled','comment',now());
INSERT INTO "OAuthApp" (id,name,"clientId","redirectUrl",dynamic,"updatedAt") VALUES ('dynamic','Dynamic','new-client','https://example.test/cb',true,now());
INSERT INTO "Automation" (id,"organizationId",name,platform,data,"updatedAt") VALUES ('automation','org','Test','test','{}',now());
INSERT INTO "AutomationRun" (id,"organizationId","automationId","integrationId",platform,"accountId","releaseId","eventId","senderId",text,"updatedAt")
  VALUES ('run','org','automation','allowed','test','channel_1','release_id','event','sender','test',now());
SQL
}

sql postgres <<'SQL'
SELECT version();
CREATE DATABASE reference;
CREATE DATABASE clean;
CREATE DATABASE historical;
CREATE DATABASE imported;
CREATE DATABASE restored;
CREATE DATABASE pushed;
SQL
run_prisma clean validate --schema "$schema"
# Incremental diff can miss duplicate index definitions with different names.
# Compare pg_indexes with a fresh schema generated directly from the datamodel.
run_prisma reference migrate diff --from-empty --to-schema-datamodel "$schema" \
  --script --output "$tmp/target.sql"
sql reference < "$tmp/target.sql"
indexes reference > "$tmp/target.indexes"
deploy_twice clean

# Original ledger, plus a full dump restored into another empty database.
run_prisma historical migrate deploy --schema "$tmp/schema.prisma"
seed historical
capture_rows historical
docker exec "$container" pg_dump -U postiz_test -Fc historical > "$tmp/historical.dump"
docker exec -i "$container" pg_restore -U postiz_test --exit-on-error -d restored < "$tmp/historical.dump"
compare_rows restored historical
[[ $(ledger historical) == "$(ledger restored)" ]]
preflight historical
expect_failure 'Unexpected migration ledger' preflight historical --baseline
sql postgres -c 'CREATE DATABASE modified TEMPLATE historical'
sql modified -c 'UPDATE "_prisma_migrations" SET checksum = repeat(chr(48), 64)'
expect_failure 'Unexpected migration ledger' preflight modified
check_upgrade historical

# SQL imported outside Prisma can have exactly the same tables but no ledger.
sql imported < "$tmp/migrations/$bootstrap/migration.sql"
seed imported
preflight imported --baseline
check_upgrade imported

# A fork deployment may also have run db push after the original migration.
# Both pushes in this script are fixture setup on disposable databases only.
for db in restored pushed; do
  run_prisma "$db" db push --skip-generate --schema "$tmp/schema.prisma"
  if [[ $db == pushed ]]; then seed "$db"; fi
  sql "$db" <<'SQL'
UPDATE "Post" SET "creationMethod"='API' WHERE id='scheduled';
INSERT INTO "Announcement" (id,title,description,color) VALUES ('announcement','Keep','Preserved','WARNING');
SQL
done
preflight restored
check_upgrade restored

# Unknown drift must stop before recording a ledger. Duplicate span keys must
# fail both the preflight and the actual migration without deleting any rows.
sql postgres -c 'CREATE DATABASE drift TEMPLATE pushed'
sql drift -c 'CREATE TABLE "mastra_unexpected" (id text)'
expect_failure 'Unknown schema' preflight drift --baseline
[[ $(sql drift -c "SELECT to_regclass('public._prisma_migrations') IS NULL") == t ]]
capture_rows pushed
expect_failure 'P3005' deploy pushed
compare_rows pushed
expect_failure 'No migration history' preflight pushed
preflight pushed --baseline
compare_rows pushed
sql postgres -c 'CREATE DATABASE duplicates TEMPLATE pushed'
sql duplicates -c 'INSERT INTO "mastra_ai_spans" SELECT * FROM "mastra_ai_spans"'
capture_rows duplicates
expect_failure 'Duplicate Mastra span keys' preflight duplicates
expect_failure 'public_mastra_ai_spans_traceid_spanid_pk' deploy duplicates
compare_rows duplicates
schema_diff duplicates "$tmp/schema.prisma"
expect_failure 'Unexpected migration ledger' preflight duplicates --baseline
check_upgrade pushed
echo 'Database upgrade validation passed. Clean install, restore, ledger and db-push upgrades, failure rollback, row preservation, repeat deploy and schema diffs verified.'
