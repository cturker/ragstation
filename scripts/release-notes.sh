#!/usr/bin/env bash
# Prints the GitHub Release notes for a version: its section of CHANGELOG.md, then how to install or update.
# Used by CI when a v* tag is pushed (and by hand: scripts/release-notes.sh 0.1.0).
set -euo pipefail

version="${1#v}"
image="ghcr.io/kmkarakaya/ragstation"

notes="$(awk -v v="$version" '
  /^## / { if (found) exit; if ($0 == "## " v || index($0, "## " v " ") == 1) { found = 1; next } }
  found
' CHANGELOG.md)"

if [ -z "$(printf '%s' "$notes" | tr -d '[:space:]')" ]; then
  echo "CHANGELOG.md has no section \"## $version\"; add one before tagging v$version." >&2
  exit 1
fi

printf '%s\n' "$notes"
cat <<EOF

## Install or update

- Docker image: \`$image:$version\` (also \`$image:latest\` while this is the newest release).
- New install: [README, Level 1](https://github.com/kmkarakaya/ragstation#level-1--try-it-in-5-minutes).
- Update an existing install: in the folder of \`docker-compose.yml\`, run \`docker compose pull\` and \`docker compose up -d\`. To stay on this version, use \`$image:$version\` instead of \`latest\` in \`docker-compose.yml\`.
EOF
