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
COPYFILE_DISABLE=1 tar -czf - package.json pnpm-lock.yaml tsconfig.json src dist assets results |
  fly sprites exec -o "$ORG" -s "$SPRITE" --stdin -- sh -c "mkdir -p $APP && rm -rf $APP/src $APP/dist && tar -xzf - -C $APP"
fly sprites exec -o "$ORG" -s "$SPRITE" --dir "$APP" -- npx --yes pnpm@10.18.2 install --prod --frozen-lockfile
fly sprites exec -o "$ORG" -s "$SPRITE" -- sh -c "sprite-env services delete http 2>/dev/null; \
  sprite-env services create http --http-port 8080 --restart always \
  --env PORT=8080 --env TRUST_PROXY=1 --env COOKIE_SECURE=1 -- \
  /bin/sh -lc 'cd $APP && exec node --import tsx src/server/main.ts'"
fly sprites config update -o "$ORG" "$SPRITE" --url-auth public
fly sprites url -o "$ORG" "$SPRITE"
