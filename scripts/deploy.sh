#!/bin/sh
# Puts the scripted demo on a Fly Sprite. Run it again to update. It sends no key, so no model runs.
#   sh scripts/deploy.sh <sprite>
# ORG is the Fly organisation. Create the Sprite first with: fly sprites create <sprite> -o "$ORG"
set -eu
ORG="${ORG:-personal}"
SPRITE="${1:?Say which Sprite, for example: sh scripts/deploy.sh countersign}"
cd "$(dirname "$0")/.."
APP=/home/sprite/countersign

pnpm build
fly sprites exec -o "$ORG" -s "$SPRITE" -- mkdir -p "$APP"
fly sprites file push -o "$ORG" -s "$SPRITE" --recursive package.json pnpm-lock.yaml tsconfig.json src dist assets results "$APP/"
fly sprites exec -o "$ORG" -s "$SPRITE" --dir "$APP" -- npx --yes pnpm@11 install --prod --frozen-lockfile
fly sprites services register -o "$ORG" -s "$SPRITE" http --port 8080 --cwd "$APP" \
  -e PORT=8080 -e TRUST_PROXY=1 -e COOKIE_SECURE=1 -- node --import tsx src/server/main.ts
fly sprites services restart -o "$ORG" -s "$SPRITE" http
fly sprites url -o "$ORG" "$SPRITE"
