#!/usr/bin/env bash
# Build the web app and publish it to BOTH frontends:
#   1) Worker "p2p-media-web-static" — serves cinema.whosworld.fun through its
#      Worker route (required because the public hostname is a SaaS custom
#      hostname on the 优选 CNAME chain; Pages custom domains cannot be used there).
#   2) Cloudflare Pages project "p2p-media-web" — keeps *.pages.dev / scinema in sync.
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
cd "$(dirname "$0")/../apps/web"

export VITE_SIGNALING_URL="${VITE_SIGNALING_URL:-https://signal.whosworld.fun}"
export VITE_BACKEND_URL="${VITE_BACKEND_URL:-https://p2p.whosworld.fun}"

pnpm build

# Workers static assets do not understand the Pages _redirects SPA rule
# (not_found_handling = single-page-application handles it instead).
rsync -a --delete --exclude '_redirects' dist/ ../web-edge/dist/
../signaling/node_modules/.bin/wrangler deploy --config ../web-edge/wrangler.toml

../signaling/node_modules/.bin/wrangler pages deploy dist --project-name p2p-media-web --branch main
