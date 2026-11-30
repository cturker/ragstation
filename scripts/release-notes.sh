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
compose="https://github.com/kmkarakaya/ragstation/releases/download/v$version/docker-compose.yml"
fence='```'
cat <<EOF

## Install or update

Docker image: \`$image:$version\` (also \`$image:latest\` while this is the newest release). The \`docker-compose.yml\` below is attached to this release.

**Update an existing install** (in the folder of \`docker-compose.yml\`; update between index jobs, the restart signs everyone out):

macOS / Linux (Terminal):

${fence}bash
cd ragstation
curl -LO $compose
docker compose pull
docker compose up -d
${fence}

Windows (PowerShell):

${fence}powershell
cd ragstation
curl.exe -LO $compose
docker compose pull
docker compose up -d
${fence}

**New install:** see [README, Level 1](https://github.com/kmkarakaya/ragstation#level-1--try-it-in-5-minutes). To stay on this version, use \`$image:$version\` instead of \`latest\` in \`docker-compose.yml\`.
EOF
