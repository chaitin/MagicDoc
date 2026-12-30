#!/bin/sh
# Run from a working tree, without replacing studio/dist or using the app DB.
set -eu
cd "$(dirname "$0")/.."
node -e 'require("playwright")'
node --test scripts/check-collaboration-scheduler.mjs studio/src/collaboration/*.test.mjs

mkdir -p .artifacts
qa=$(mktemp -d "$PWD/.artifacts/collaboration.XXXXXXXX")
db=
cleanup() {
  if [ -n "$db" ]; then docker stop -t 3 "$db" >/dev/null || echo "Check PostgreSQL container $db" >&2; fi
  rm -rf "$qa"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
mkdir -p "$qa/studio" "$qa/scripts"
cp -R studio/server "$qa/studio/"
cp scripts/check-*.cjs "$qa/scripts/"
# Protocol writers use the same scheduler and model libraries as Studio.
cp studio/package.json "$qa/studio/"
ln -s "$PWD/studio/src" "$qa/studio/src"
ln -s "$PWD/studio/node_modules" "$qa/studio/node_modules"
(cd studio && npm run build -- --outDir "$qa/studio/dist")
node "$qa/scripts/check-session-expiry.cjs"

# A new database per invocation keeps offline/reconnect tests independent.
export STUDIO_TEST_DATABASE=collaboration_test DB_USER=postgres DB_HOST=127.0.0.1
DB_PWD=$(openssl rand -hex 16)
export DB_PWD
db=$(POSTGRES_PASSWORD="$DB_PWD" docker run --rm -d -p 127.0.0.1::5432 \
  -e POSTGRES_DB="$STUDIO_TEST_DATABASE" -e POSTGRES_PASSWORD postgres:16-alpine)
DB_PORT=$(docker port "$db" 5432/tcp | sed -n '1s/.*://p')
export DB_PORT
retries=40
until docker exec "$db" pg_isready -q -h 127.0.0.1 -U "$DB_USER" -d "$STUDIO_TEST_DATABASE"; do
  retries=$((retries-1))
  if [ "$retries" -eq 0 ]; then echo "Test PostgreSQL did not start" >&2; exit 1; fi
  sleep 1
done
cd "$qa/studio/server"
tests='Collaboration.*|Presence.*|CodeMirrorUTF16|MarkdownBatchConflict|RichShortcutsBrowser'
tests="$tests|DocumentAttachments|ImageResizeBrowser|OfficeMode|Sharing|DocumentAddressBrowser"
tests="$tests|ChatConcurrentApproval|ChatMentionBrowser|ChatMentionGroupAccess|MentionAccess.*|MentionGrantAfterConcurrentShare|MentionNotifyDoesNotBlockSaveAndRechecksAccess"
STUDIO_BROWSER_TEST=1 STUDIO_LOAD_USERS="${STUDIO_LOAD_USERS:-4}" \
  go test -tags nodynamic -v -count=1 -timeout 10m \
  -run "^Test($tests)$" .
