#!/bin/bash
# Run from the host terminal. Only the disposable database is used.
set -euo pipefail
cd "$(dirname "$0")/.."
build=$(mktemp -d)
node_modules/.bin/tsc --strict --skipLibCheck --target ES2020 --module commonjs --types node --rootDir . --outDir "$build" tests/ads-prisma-isolated.ts
docker image inspect postgres:16-alpine >/dev/null
secret=$(node -p "require('node:crypto').randomBytes(32).toString('hex')")
cid=$(POSTGRES_PASSWORD="$secret" docker run --rm --pull=never -d \
  --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD \
  -p 127.0.0.1::5432 postgres:16-alpine)
[[ "$cid" =~ ^[a-f0-9]{64}$ ]] || exit 1
trap 'docker stop -t 5 "$cid" >/dev/null' EXIT
endpoint=$(docker port "$cid" 5432/tcp)
[[ "$endpoint" =~ ^127\.0\.0\.1:[0-9]+$ ]] || exit 1
for ((i=0;i<60;i++)); do
  if docker exec "$cid" pg_isready -q -h 127.0.0.1 -U postgres; then
    docker exec "$cid" createdb -U postgres ads_simulation_fixture
    mkdir -p "$build/lib/.prisma"
    cp -R node_modules/.prisma/client "$build/lib/.prisma/client"
    docker exec "$cid" createdb -U postgres ads_keyword_fixture
    fixture="postgresql://postgres:$secret@$endpoint/ads_keyword_fixture"
    cp prisma/schema.prisma "$build/schema.prisma"
    root=$PWD
    (cd "$build" && DATABASE_URL="$fixture" CHECKPOINT_DISABLE=1 "$root/node_modules/.bin/prisma" db push --skip-generate --schema schema.prisma)
    ADS_ISOLATED_URL="$fixture" ADS_FIXTURE_CLIENT="$build/lib/.prisma/client" NODE_PATH="$PWD/node_modules" node tests/ads-keyword-rollback.cjs
    ADS_ISOLATED_URL="postgresql://postgres:$secret@$endpoint/ads_simulation_fixture" NODE_PATH="$PWD/node_modules" node "$build/tests/ads-prisma-isolated.js"
    exit 0
  fi
  sleep 1
done
exit 1
