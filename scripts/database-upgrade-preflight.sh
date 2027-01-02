#!/usr/bin/env bash
set -euo pipefail

# Run once, with writers stopped, before upgrading a populated Juston database.
# The default is read-only. --baseline records only the verified old bootstrap.
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?Export the URL of the database to check}"
record=false
case "$#:${1:-}" in
  0:) ;;
  1:--baseline) record=true ;;
  *) echo "Usage: $0 [--baseline]" >&2; exit 1 ;;
esac

fork=d603417fdbf0df18c35568feecea14b39a3b6349
schema=libraries/nestjs-libraries/src/database/prisma/schema.prisma
bootstrap=20260313_add_scoped_api_tokens
sql="${schema%/*}/migrations/$bootstrap/migration.sql"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git show "$fork:$schema" > "$tmp/fork.prisma"
git show "$fork:$sql" | cmp - "$sql"
checksum="$(node -p 'require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex")' "$sql")"

# Prisma diff intentionally ignores the ledger. Check it separately below.
compare() {
  pnpm exec prisma migrate diff --from-schema-datasource "$schema" \
    --to-schema-datamodel "$1" --exit-code
}
if compare "$tmp/fork.prisma" > "$tmp/fork.diff"; then
  echo 'Matched the d603417f schema.'
else
  status=$?
  if [[ $status != 2 ]]; then cat "$tmp/fork.diff" >&2; exit "$status"; fi

  # The immutable SQL bootstrap predates these additions to the fork schema.
  sed -e '/^enum CreationMethod {/,/^}/d' -e '/^enum AnnouncementColor {/,/^}/d' \
    -e '/^model Announcement {/,/^}/d' -e '/^  creationMethod /d' \
    -e '/^  @@index(\[creationMethod\])/d' "$tmp/fork.prisma" > "$tmp/bootstrap.prisma"
  if ! compare "$tmp/bootstrap.prisma" > "$tmp/bootstrap.diff"; then
    echo 'Unknown schema. Diff against d603417f and then the SQL bootstrap follows.' >&2
    cat "$tmp/fork.diff" "$tmp/bootstrap.diff" >&2
    exit 1
  fi
  echo 'Matched the historical SQL bootstrap.'
fi

# An existing failed migration must never be marked applied by this script.
pnpm exec prisma db execute --schema "$schema" --stdin <<SQL
DO \$check\$
DECLARE
    entries bigint := 0;
BEGIN
    IF to_regclass(format('%I._prisma_migrations', current_schema())) IS NOT NULL THEN
        SELECT count(*) INTO entries FROM "_prisma_migrations";
        IF entries > 0 AND ($record OR entries <> 1 OR NOT EXISTS (
            SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '$bootstrap'
              AND checksum = '$checksum' AND finished_at IS NOT NULL AND rolled_back_at IS NULL
        )) THEN
            RAISE EXCEPTION 'Unexpected migration ledger for this operation. Inspect _prisma_migrations before continuing.';
        END IF;
    END IF;
    IF entries = 0 AND NOT $record THEN
        RAISE EXCEPTION 'No migration history. Verify the backup and rerun with --baseline to record the historical bootstrap.';
    END IF;
    IF EXISTS (SELECT 1 FROM "mastra_ai_spans" GROUP BY "traceId", "spanId" HAVING count(*) > 1) THEN
        RAISE EXCEPTION 'Duplicate Mastra span keys prevent creating the primary key. Investigate before upgrading.';
    END IF;
END;
\$check\$;
SQL

if [[ $record == true ]]; then
  pnpm exec prisma migrate resolve --applied "$bootstrap" --schema "$schema"
fi
echo 'Database is ready for prisma migrate deploy.'
