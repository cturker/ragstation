#!/usr/bin/env bash
# RAGStation installer for macOS and Linux (bash 3.2 or newer, Docker with Compose 2.20 or newer).
#
# Asks which vector databases, embedding models and (optionally) chat models you want, writes .env next to
# docker-compose.yml, downloads and starts only what you chose and prints the setup code of the first admin. Nothing
# is downloaded before the questions are answered. Run it again to add a database or a model; it keeps what is
# installed. `bash install.sh --help` lists the options.
# shellcheck disable=SC2086 # the space-separated lists are split on purpose (globbing is off: set -f)
set -euo pipefail
set -f

STORES_ALL="chroma qdrant pgvector weaviate milvus lancedb"
# Databases with a container of their own; each has a compose profile of the same name. Chroma has no profile: it runs
# unless docker-compose.no-chroma.yml is among the compose files (COMPOSE_FILE in .env), which takes it away from
# Docker altogether (no image, no container). LanceDB runs inside the backend.
CONTAINER_STORES="qdrant pgvector weaviate milvus"
MANAGED_PROFILES="qdrant pgvector weaviate milvus ollama"
OLLAMA_DOCKER_URL="http://ollama:11434/v1"
OLLAMA_HOST_URL="http://host.docker.internal:11434/v1"
# Asked by the TLS check: the Hugging Face API, a file of the built-in model (it redirects to the CDN that serves the
# large files) and, when Ollama models are chosen, the Ollama registry.
TLS_CHECK_URLS="https://huggingface.co/api/models?limit=1 https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/main/onnx/model_quantized.onnx"
TLS_CHECK_OLLAMA_URL="https://registry.ollama.ai/v2/"
# The files of a built-in model, as the backend reads them from ./models/<model> (requiredFiles in
# src/embeddings/models.ts, and the tokenizer's settings), and where they come from.
BUILTIN_MODEL_FILES="config.json tokenizer.json tokenizer_config.json onnx/model_quantized.onnx onnx/model_quantized.onnx_data"
MODEL_FILES_URL="https://huggingface.co"
# The image `--build` makes from this folder, unless .env names another one (RAGSTATION_IMAGE). It never carries the
# name of the official image.
LOCAL_IMAGE="ragstation:local"
OFFICIAL_IMAGE="ghcr.io/kmkarakaya/ragstation"
NO_CHROMA_FILE="docker-compose.no-chroma.yml"
NETWORK_FILE="docker-compose.network.yml"
# Linux, when the network Docker chose overlaps a route of this computer (a VPN): the first of these that overlaps no
# route becomes the network of this stack.
SUBNET_CANDIDATES="10.231.0.0/24 10.232.0.0/24 10.233.0.0/24 10.234.0.0/24 10.235.0.0/24 10.236.0.0/24 10.237.0.0/24 10.238.0.0/24 10.239.0.0/24 192.168.231.0/24"

usage() {
  cat <<'EOF'
Usage: bash install.sh [options]

Without options it asks. Options answer the questions in advance:

  --stores LIST      vector databases, names or numbers (e.g. 1,3 or chroma,pgvector):
                     1 chroma, 2 qdrant, 3 pgvector, 4 weaviate, 5 milvus, 6 lancedb
  --models LIST      embedding models, numbers or names from the list (e.g. 1,2); none = no model
  --chat-models LIST chat models for written answers, numbers or names from their list (e.g. 1); none = search only
  --ollama WHERE     docker (Ollama in a container, CPU) or host (the Ollama already running on this computer)
  --ca-bundle FILE   give the containers this CA bundle (networks with TLS inspection)
  --no-ca            do not check for TLS inspection
  --build            build the backend image from this folder (a clone of the repository) instead of pulling the
                     official one: as ragstation:local, or as the image .env names already (RAGSTATION_IMAGE);
                     .env keeps the choice. On a VPN whose routes clash with Docker's network:
                     BUILDX_BUILDER=default bash install.sh --build
  --subnet CIDR      the network of the containers (e.g. 10.231.0.0/24), for a VPN whose routes cover the one Docker
                     chooses. On Linux install.sh finds such a clash and picks a free network by itself.
  --yes              ask nothing: what is not given keeps its current value, else the default (models: the built-in
                     one on the first run, none on a later run)
  --dry-run          print the .env and the commands instead of writing and running them
  --list-models      print the model list (tab-separated) and exit
  -h, --help         this text

A database is never removed: one installed before stays installed (its collections need it). Models that were
downloaded stay as well. What was not chosen is never downloaded: no image, no model file.
EOF
}

say() { printf '%s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
contains() { case " $1 " in *" $2 "*) return 0 ;; esac; return 1; }
join_by() { local IFS=$1; shift; printf '%s' "$*"; }
split_list() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr ',;' '  '; }

opt_stores="" opt_models="" opt_chat="" opt_subnet="" opt_ollama="" opt_ca="" opt_no_ca=0 opt_build=0 opt_yes=0 dry_run=0 list_models=0
while [ $# -gt 0 ]; do
  case $1 in
    --stores) opt_stores=${2:?--stores needs a list}; shift 2 ;;
    --stores=*) opt_stores=${1#*=}; shift ;;
    --models) opt_models=${2:?--models needs a list}; shift 2 ;;
    --models=*) opt_models=${1#*=}; shift ;;
    --chat-models) opt_chat=${2:?--chat-models needs a list or none}; shift 2 ;;
    --chat-models=*) opt_chat=${1#*=}; shift ;;
    --subnet) opt_subnet=${2:?--subnet needs a network, e.g. 10.231.0.0/24}; shift 2 ;;
    --subnet=*) opt_subnet=${1#*=}; shift ;;
    --ollama) opt_ollama=${2:?--ollama needs docker or host}; shift 2 ;;
    --ollama=*) opt_ollama=${1#*=}; shift ;;
    --ca-bundle) opt_ca=${2:?--ca-bundle needs a file}; shift 2 ;;
    --ca-bundle=*) opt_ca=${1#*=}; shift ;;
    --no-ca) opt_no_ca=1; shift ;;
    --build) opt_build=1; shift ;;
    --yes|-y) opt_yes=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    --list-models) list_models=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (bash install.sh --help lists them)" ;;
  esac
done
case $opt_ollama in ""|docker|host) ;; *) die "--ollama is docker or host, not: $opt_ollama" ;; esac

# ---- networks (a.b.c.d/n) ----
valid_cidr() {
  local IFS=./ part count=0
  case $1 in *[!0-9./]*|*/*/*|.*|*..*) return 1 ;; */*) ;; *) return 1 ;; esac
  for part in $1; do
    count=$((count + 1))
    if [ -z "$part" ] || [ ${#part} -gt 3 ]; then return 1; fi
    if [ $count -le 4 ]; then [ "$((10#$part))" -le 255 ] || return 1; else [ "$((10#$part))" -le 32 ] || return 1; fi
  done
  [ $count -eq 5 ]
}
ip_number() { local IFS=.; set -- $1; printf '%s' "$(((10#$1 << 24) + (10#$2 << 16) + (10#$3 << 8) + 10#$4))"; }
cidr_overlap() { # two networks share addresses: equal under the shorter of their two prefixes
  local a=${1%/*} b=${2%/*} n=${1#*/} m=${2#*/} mask
  if [ "$m" -lt "$n" ]; then n=$m; fi
  mask=$(((0xFFFFFFFF << (32 - n)) & 0xFFFFFFFF))
  [ "$(($(ip_number "$a") & mask))" -eq "$(($(ip_number "$b") & mask))" ]
}
if [ -n "$opt_subnet" ]; then
  valid_cidr "$opt_subnet" || die "--subnet needs a network like 10.231.0.0/24, not: $opt_subnet"
fi

orig_pwd=$PWD
cd "$(cd "$(dirname "$0")" && pwd)"
[ -f docker-compose.yml ] || die "docker-compose.yml is missing: keep install.sh in the folder of docker-compose.yml."

# ---- the model catalog (one model per line, read without a JSON parser) ----
if [ -f catalog/embedding-models.json ]; then
  CATALOG=catalog/embedding-models.json
elif [ -f embedding-models.json ]; then
  CATALOG=embedding-models.json
else
  die "catalog/embedding-models.json is missing next to install.sh."
fi
json_str() { printf '%s\n' "$1" | sed -n "s/.*\"$2\": *\"\([^\"]*\)\".*/\1/p"; }
json_num() { printf '%s\n' "$1" | sed -n "s/.*\"$2\": *\([0-9][0-9]*\).*/\1/p"; }
M_ID=() M_PROVIDER=() M_MODEL=() M_LABEL=() M_MB=() M_CTX=() M_NOTE=()
while IFS= read -r line || [ -n "$line" ]; do
  case $line in *'"id":'*) ;; *) continue ;; esac
  M_ID+=("$(json_str "$line" id)")
  M_PROVIDER+=("$(json_str "$line" provider)")
  M_MODEL+=("$(json_str "$line" model)")
  M_LABEL+=("$(json_str "$line" label)")
  M_MB+=("$(json_num "$line" downloadMb)")
  M_CTX+=("$(json_num "$line" contextTokens)")
  M_NOTE+=("$(json_str "$line" note)")
done < "$CATALOG"
[ ${#M_ID[@]} -gt 0 ] || die "no models in $CATALOG."
# Chat models (optional, all of them Ollama models): the same kind of file next to the other one.
CHAT_CATALOG=${CATALOG%embedding-models.json}chat-models.json
C_ID=() C_MODEL=() C_LABEL=() C_MB=() C_NOTE=()
if [ -f "$CHAT_CATALOG" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in *'"id":'*) ;; *) continue ;; esac
    C_ID+=("$(json_str "$line" id)")
    C_MODEL+=("$(json_str "$line" model)")
    C_LABEL+=("$(json_str "$line" label)")
    C_MB+=("$(json_num "$line" downloadMb)")
    C_NOTE+=("$(json_str "$line" note)")
  done < "$CHAT_CATALOG"
fi

if [ "$list_models" = 1 ]; then
  i=0
  while [ $i -lt ${#M_ID[@]} ]; do
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$((i + 1))" "${M_ID[$i]}" "${M_PROVIDER[$i]}" "${M_MODEL[$i]}" \
      "${M_MB[$i]}" "${M_CTX[$i]}" "${M_LABEL[$i]}"
    i=$((i + 1))
  done
  exit 0
fi

# ---- prerequisites ----
if [ "$dry_run" = 0 ]; then
  command -v docker >/dev/null 2>&1 || die "Docker is not installed (README, Level 1, says how)."
  docker compose version >/dev/null 2>&1 || die "docker compose is missing: install Docker Compose v2."
  docker info >/dev/null 2>&1 || die "Docker is not running: start Docker Desktop (or the Docker service) and try again."
  command -v curl >/dev/null 2>&1 || die "curl is needed."
  compose_version=$(docker compose version --short 2>/dev/null | sed 's/^v//')
  compose_major=${compose_version%%.*}
  compose_minor=${compose_version#*.}
  compose_minor=${compose_minor%%.*}
  case "$compose_major$compose_minor" in
    *[!0-9]*|"") warn "unknown Docker Compose version ($compose_version); 2.20 or newer is needed." ;;
    *) if [ "$compose_major" -lt 2 ] || { [ "$compose_major" -eq 2 ] && [ "$compose_minor" -lt 20 ]; }; then
         die "Docker Compose $compose_version is too old: 2.20 or newer is needed."
       fi ;;
  esac
fi

# ---- .env: changed in a working copy, written before the docker commands ----
ENV_FILE=.env
ENV_WORK=$(mktemp "${TMPDIR:-/tmp}/ragstation-env.XXXXXX")
trap 'rm -f "$ENV_WORK" "$ENV_WORK.new"' EXIT
if [ -f "$ENV_FILE" ]; then
  cat "$ENV_FILE" > "$ENV_WORK"
  if [ -s "$ENV_WORK" ] && [ "$(tail -c 1 "$ENV_WORK" | wc -l)" -eq 0 ]; then echo >> "$ENV_WORK"; fi
else
  printf '%s\n' "# RAGStation machine settings (.env.example lists them all). Written by install.sh: run it again to add" \
    "# vector databases or models. After a change by hand, run \`docker compose up -d\` again." "" > "$ENV_WORK"
fi

env_get() {
  local line
  line=$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_WORK" | tail -n 1 || true)
  line=${line#*=}
  line=${line%$'\r'}
  case $line in
    \"*\") line=${line#\"}; line=${line%\"} ;;
    \'*\') line=${line#\'}; line=${line%\'} ;;
    *) line=${line%%[[:space:]]#*} ;;
  esac
  printf '%s' "$line"
}

env_set() {
  local key=$1 value=$2
  case $value in *"'"*) die "a value with a single quote cannot go into .env: $value" ;; esac
  case $value in *[!A-Za-z0-9_./:,@+=-]*) value="'$value'" ;; esac
  K=$key L="$key=$value" awk '
    BEGIN { k = ENVIRON["K"]; l = ENVIRON["L"]; done = 0 }
    $0 ~ "^[ \t]*(export[ \t]+)?" k "=" { if (!done) { print l; done = 1 }; next }
    { print }
    END { if (!done) print l }
  ' "$ENV_WORK" > "$ENV_WORK.new"
  mv "$ENV_WORK.new" "$ENV_WORK"
}

env_unset() {
  K=$1 awk 'BEGIN { k = ENVIRON["K"] } $0 ~ "^[ \t]*(export[ \t]+)?" k "=" { next } { print }' "$ENV_WORK" > "$ENV_WORK.new"
  mv "$ENV_WORK.new" "$ENV_WORK"
}

env_backed_up=0
save_env() {
  [ "$dry_run" = 0 ] || return 0
  if [ -f "$ENV_FILE" ]; then
    # .env holds the database password: only its owner may read it, also when it was made by hand before.
    chmod 600 "$ENV_FILE"
    cmp -s "$ENV_WORK" "$ENV_FILE" && return 0
    if [ "$env_backed_up" = 0 ]; then
      cp "$ENV_FILE" "$ENV_FILE.bak"
      chmod 600 "$ENV_FILE.bak"
      env_backed_up=1
    fi
  else
    (umask 077 && : > "$ENV_FILE")
  fi
  cat "$ENV_WORK" > "$ENV_FILE"
}

# Runs a command, or prints it in a dry run.
run() {
  if [ "$dry_run" = 1 ]; then printf '+ %s\n' "$*"; else "$@"; fi
}

ask() { # prompt, default -> REPLY (the default without a terminal answer, with --yes or at end of input)
  local answer=""
  if [ "$opt_yes" = 1 ]; then REPLY=$2; return 0; fi
  IFS= read -r -p "$1" answer || answer=""
  REPLY=${answer:-$2}
}

# ---- vector databases ----
store_number() {
  case $1 in
    1) echo chroma ;; 2) echo qdrant ;; 3) echo pgvector ;; 4) echo weaviate ;; 5) echo milvus ;; 6) echo lancedb ;;
    *) return 1 ;;
  esac
}
parse_stores() { # list -> PARSED (canonical order, space-separated)
  local item name picked=" "
  for item in $(split_list "$1"); do
    if name=$(store_number "$item"); then
      :
    elif contains "$STORES_ALL" "$item"; then
      name=$item
    else
      say "Unknown vector database: $item" >&2
      return 1
    fi
    picked="$picked$name "
  done
  PARSED=""
  for name in $STORES_ALL; do
    if contains "$picked" "$name"; then PARSED="$PARSED $name"; fi
  done
  PARSED=${PARSED# }
  if [ -z "$PARSED" ]; then say "Choose at least one vector database." >&2; return 1; fi
}

installed=""
if [ -n "$(env_get RAG_VECTOR_STORES)" ]; then
  parse_stores "$(env_get RAG_VECTOR_STORES)" || die "RAG_VECTOR_STORES in .env is not valid."
  installed=$PARSED
elif [ -f data/registry.sqlite ] || [ -d chroma_data ]; then
  installed=chroma # an installation from before install.sh: Chroma only
fi

if [ -n "$opt_stores" ]; then
  parse_stores "$opt_stores" || die "check --stores."
  chosen=$PARSED
else
  say "Vector databases (one or more, e.g. 1,3):"
  say "  1) Chroma   2) Qdrant   3) pgvector (PostgreSQL)   4) Weaviate   5) Milvus   6) LanceDB (no container)"
  if [ -n "$installed" ]; then
    say "  Chosen earlier (saved in .env, kept): $(join_by , $installed). To start over, delete .env and run this again."
  fi
  while :; do
    ask "> " "$(join_by , ${installed:-chroma})"
    if parse_stores "$REPLY"; then break; fi
    if [ "$opt_yes" = 1 ] || [ ! -t 0 ]; then die "check the vector databases."; fi
  done
  chosen=$PARSED
fi
kept=""
for name in $installed; do
  if ! contains "$chosen" "$name"; then kept="$kept $name"; fi
done
if [ -n "$kept" ]; then
  say "Keeping${kept}: install.sh does not remove a database that is installed."
  parse_stores "$chosen$kept"
  chosen=$PARSED
fi

# ---- embedding models ----
ctx_label() { if [ "$1" -ge 1024 ]; then printf '%sK' "$(($1 / 1024))"; else printf '%s' "$1"; fi; }
parse_models() { # list -> PARSED_MODELS (catalog indexes)
  local item i found
  PARSED_MODELS=""
  for item in $(split_list "$1"); do
    case $item in none|0) continue ;; esac
    found=""
    i=0
    while [ $i -lt ${#M_ID[@]} ]; do
      if [ "$item" = "$((i + 1))" ] || [ "$item" = "${M_ID[$i]}" ] || [ "$item" = "${M_MODEL[$i]}" ]; then found=$i; break; fi
      i=$((i + 1))
    done
    if [ -z "$found" ]; then say "Unknown model: $item" >&2; return 1; fi
    if ! contains "$PARSED_MODELS" "$found"; then PARSED_MODELS="$PARSED_MODELS $found"; fi
  done
  PARSED_MODELS=${PARSED_MODELS# }
}

# A run after the first one (install.sh wrote RAG_VECTOR_STORES) adds what is asked for and nothing else: the answer
# without a choice is none. The first run offers the built-in model.
model_default=1
if [ -n "$(env_get RAG_VECTOR_STORES)" ]; then model_default=none; fi
if [ -n "$opt_models" ]; then
  parse_models "$opt_models" || die "check --models."
else
  say ""
  say "Embedding models (one or more, e.g. 1,2; none = no download):"
  i=0
  while [ $i -lt ${#M_ID[@]} ]; do
    where=Ollama
    if [ "${M_PROVIDER[$i]}" = builtin ]; then where=built-in; fi
    printf '  %2d) %-26s %-9s %5s MB  %4s  %s\n' "$((i + 1))" "${M_LABEL[$i]}" "$where" "${M_MB[$i]}" \
      "$(ctx_label "${M_CTX[$i]}")" "${M_NOTE[$i]}"
    i=$((i + 1))
  done
  if [ "$model_default" = none ]; then
    say "  Installed earlier: the models downloaded then stay. Enter = none (nothing more is downloaded)."
  fi
  while :; do
    ask "> " "$model_default"
    if parse_models "$REPLY"; then break; fi
    if [ "$opt_yes" = 1 ] || [ ! -t 0 ]; then die "check the models."; fi
  done
fi
ollama_models=""
builtin_models=""
model_labels=""
for i in $PARSED_MODELS; do
  model_labels="$model_labels, ${M_LABEL[$i]}"
  if [ "${M_PROVIDER[$i]}" = ollama ]; then ollama_models="$ollama_models ${M_MODEL[$i]}"; fi
  if [ "${M_PROVIDER[$i]}" = builtin ]; then builtin_models="$builtin_models ${M_MODEL[$i]}"; fi
done
model_labels=${model_labels#, }

# ---- chat models (optional: without one RAGStation searches, and writes no answers) ----
parse_chat_models() { # list -> PARSED_CHAT (catalog indexes)
  local item i found
  PARSED_CHAT=""
  for item in $(split_list "$1"); do
    case $item in none|0) continue ;; esac
    found=""
    i=0
    while [ $i -lt ${#C_ID[@]} ]; do
      if [ "$item" = "$((i + 1))" ] || [ "$item" = "${C_ID[$i]}" ] || [ "$item" = "${C_MODEL[$i]}" ]; then found=$i; break; fi
      i=$((i + 1))
    done
    if [ -z "$found" ]; then say "Unknown chat model: $item" >&2; return 1; fi
    if ! contains "$PARSED_CHAT" "$found"; then PARSED_CHAT="$PARSED_CHAT $found"; fi
  done
  PARSED_CHAT=${PARSED_CHAT# }
}
PARSED_CHAT=""
if [ -n "$opt_chat" ]; then
  if [ ${#C_ID[@]} -eq 0 ] && [ "$(split_list "$opt_chat")" != none ]; then die "$CHAT_CATALOG is missing next to install.sh."; fi
  parse_chat_models "$opt_chat" || die "check --chat-models."
elif [ ${#C_ID[@]} -gt 0 ]; then
  say ""
  say "Chat model for written answers (Enter = none: search only). Runs in Ollama; one downloaded earlier stays:"
  i=0
  while [ $i -lt ${#C_ID[@]} ]; do
    printf '  %2d) %-26s %5s MB  %s\n' "$((i + 1))" "${C_LABEL[$i]}" "${C_MB[$i]}" "${C_NOTE[$i]}"
    i=$((i + 1))
  done
  while :; do
    ask "> " none
    if parse_chat_models "$REPLY"; then break; fi
    if [ "$opt_yes" = 1 ] || [ ! -t 0 ]; then die "check the chat models."; fi
  done
fi
chat_models=""
chat_labels=""
for i in $PARSED_CHAT; do
  chat_labels="$chat_labels, ${C_LABEL[$i]}"
  chat_models="$chat_models ${C_MODEL[$i]}"
done
chat_labels=${chat_labels#, }
# Everything Ollama has to download: the embedding models and the chat models that were chosen.
ollama_pulls=$ollama_models
for m in $chat_models; do
  if ! contains "$ollama_pulls" "$m"; then ollama_pulls="$ollama_pulls $m"; fi
done

# ---- Ollama: in Docker or on this computer ----
host_ollama_up() { curl -fsS -m 2 -o /dev/null http://localhost:11434/api/version 2>/dev/null; }
current_ollama_url=$(env_get RAG_OLLAMA_URL)
ollama_where=$opt_ollama
if [ -z "$ollama_where" ] && [ -n "$ollama_pulls" ]; then
  if [ -n "$current_ollama_url" ]; then
    case $current_ollama_url in *//ollama:*) ollama_where=docker ;; *) ollama_where=host ;; esac
  elif [ "$dry_run" = 0 ] && host_ollama_up; then
    say ""
    say "Ollama: 1) run in Docker (CPU)   2) use Ollama on this computer (found: http://localhost:11434)"
    while :; do
      ask "> " 2
      case $REPLY in
        1|docker) ollama_where=docker; break ;;
        2|host) ollama_where=host; break ;;
      esac
      if [ "$opt_yes" = 1 ] || [ ! -t 0 ]; then die "answer 1 or 2."; fi
    done
  else
    ollama_where=docker
  fi
fi

# ---- write the choices ----
profiles=""
for p in $(split_list "$(env_get COMPOSE_PROFILES)"); do
  if ! contains "$MANAGED_PROFILES" "$p"; then profiles="$profiles $p"; fi # the user's own profiles stay
  if [ "$p" = ollama ] && [ -z "$ollama_where" ]; then ollama_where=docker; fi # set up before, nothing asked now
done
for name in $chosen; do
  if contains "$CONTAINER_STORES" "$name"; then profiles="$profiles $name"; fi
done
if [ "$ollama_where" = docker ]; then profiles="$profiles ollama"; fi

env_set RAG_VECTOR_STORES "$(join_by , $chosen)"
env_set COMPOSE_PROFILES "$(join_by , $profiles)"
if contains "$chosen" pgvector && [ -z "$(env_get PGVECTOR_PASSWORD)" ]; then
  env_set PGVECTOR_PASSWORD "$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
fi
case $ollama_where in
  docker) env_set RAG_OLLAMA_URL "$OLLAMA_DOCKER_URL" ;;
  host) env_set RAG_OLLAMA_URL "$OLLAMA_HOST_URL" ;;
esac

compose_file_on() { # FILE joins the compose files of .env (and an override file keeps being read)
  local files
  files=$(env_get COMPOSE_FILE)
  if [ -z "$files" ]; then files=docker-compose.yml; fi
  if [ -f docker-compose.override.yml ]; then # also one that was made after COMPOSE_FILE was written
    case ":$files:" in *:docker-compose.override.yml:*) ;; *) files="$files:docker-compose.override.yml" ;; esac
  fi
  case ":$files:" in *":$1:"*) ;; *) files="$files:$1" ;; esac
  env_set COMPOSE_FILE "$files"
  env_set COMPOSE_PATH_SEPARATOR ":"
}
compose_file_off() { # FILE leaves the compose files of .env
  local files drop=":$1:"
  files=":$(env_get COMPOSE_FILE):"
  case $files in *"$drop"*) ;; *) return 0 ;; esac
  files=${files/$drop/:}
  files=${files#:}
  files=${files%:}
  if [ "$files" = docker-compose.yml ]; then # what Docker reads without the two lines
    env_unset COMPOSE_FILE
    env_unset COMPOSE_PATH_SEPARATOR
  else
    env_set COMPOSE_FILE "$files"
  fi
}
ca_file_on() { compose_file_on docker-compose.ca.yml; }

# Chroma that was not chosen does not exist for Docker: docker-compose.no-chroma.yml puts it in a profile that nothing
# turns on, so neither `docker compose pull` nor `up` touches it. (CHROMA_REPLICAS, the switch of an earlier
# install.sh, only stopped the container; its line leaves .env.)
env_unset CHROMA_REPLICAS
write_file() { # name, then the lines; a dry run only says so
  local name=$1
  shift
  if [ "$dry_run" = 1 ]; then say "+ (write $name)"; else printf '%s\n' "$@" > "$name"; fi
}
if contains "$chosen" chroma; then
  compose_file_off "$NO_CHROMA_FILE"
else
  if [ ! -f "$NO_CHROMA_FILE" ]; then
    write_file "$NO_CHROMA_FILE" "# Chroma was not chosen: this file takes it away from Docker (no image, no container)." \
      "# install.sh adds it to COMPOSE_FILE in .env." "services:" "  chroma:" '    profiles: ["chroma-off"]'
  fi
  compose_file_on "$NO_CHROMA_FILE"
fi

# The network of the containers: pinned with --subnet, or later when the one Docker chose clashes with a route.
pin_subnet() {
  write_file "$NETWORK_FILE" "# Written by install.sh: the network of the containers, one that no route of this computer (a VPN) covers." \
    "# To change it: bash install.sh --subnet CIDR." "networks:" "  default:" "    ipam:" "      config:" "        - subnet: $1"
  compose_file_on "$NETWORK_FILE"
}
if [ -n "$opt_subnet" ]; then pin_subnet "$opt_subnet"; fi
if [ -n "$opt_ca" ]; then
  case $opt_ca in /*) ;; *) opt_ca="$orig_pwd/$opt_ca" ;; esac
  [ -s "$opt_ca" ] || die "CA bundle not found or empty: $opt_ca"
  env_set EXTRA_CA_CERTS "$opt_ca"
  ca_file_on
elif [ -n "$(env_get EXTRA_CA_CERTS)" ]; then
  ca_file_on
fi

# --build: the backend runs the image built here from now on (also after a run without --build).
if [ "$opt_build" = 1 ]; then
  [ -f Dockerfile ] || die "--build needs a clone of the repository (there is no Dockerfile here)."
  # The name .env has already is built again; the official name is never given to a build of this folder.
  case $(env_get RAGSTATION_IMAGE) in ""|"$OFFICIAL_IMAGE"|"$OFFICIAL_IMAGE":*|"$OFFICIAL_IMAGE"@*) env_set RAGSTATION_IMAGE "$LOCAL_IMAGE" ;; esac
fi
backend_image=$(env_get RAGSTATION_IMAGE)
# An image of this computer (built here): not the official one, and it is among the images of this computer.
image_is_local() {
  case $backend_image in ""|"$OFFICIAL_IMAGE"|"$OFFICIAL_IMAGE":*|"$OFFICIAL_IMAGE"@*) return 1 ;; esac
  if [ "$backend_image" = "$LOCAL_IMAGE" ]; then return 0; fi
  [ "$dry_run" = 0 ] && docker image inspect "$backend_image" >/dev/null 2>&1
}

if [ "$dry_run" = 0 ]; then mkdir -p data models; fi
save_env

# ---- images ----
say ""
# Only the images of what will run are downloaded: the profiles in .env name the chosen databases (and Ollama), and
# Chroma that was not chosen is not a service any more.
say "Vector databases: ${chosen// /, }. Downloading the images ..."
if [ "$opt_build" = 1 ]; then
  say "Building the backend image $backend_image from this folder ..."
  run docker build --network host --tag "$backend_image" . \
    || die "the image build failed (see above). Fix it and run: bash install.sh --build"
  if [ "$dry_run" = 0 ] && ! docker image inspect "$backend_image" >/dev/null 2>&1; then
    die "the build finished, but $backend_image is not among this computer's images (a buildx builder that keeps its results?). Try: BUILDX_BUILDER=default bash install.sh --build"
  fi
  run docker compose pull --ignore-buildable || warn "some images could not be downloaded; docker compose up tries again."
elif image_is_local; then
  # Built here before: there is nothing to pull for the backend.
  if [ "$dry_run" = 0 ] && ! docker image inspect "$backend_image" >/dev/null 2>&1; then
    die "RAGSTATION_IMAGE=$backend_image in .env, but that image is not on this computer. Build it with: bash install.sh --build (or remove the line from .env to use the official image)."
  fi
  say "The backend keeps the image built from this folder ($backend_image); bash install.sh --build builds it again."
  run docker compose pull --ignore-buildable || warn "some images could not be downloaded; docker compose up tries again."
else
  run docker compose pull || warn "some images could not be downloaded; docker compose up tries again."
fi

# ---- the network of the containers (Linux): does a route of this computer cover it? ----
# A VPN whose routes cover the network Docker chose leaves the containers without a network: nothing downloads and
# their ports do not answer. The network is made first (no container starts), compared with `ip -4 route`, and on an
# overlap replaced by the first candidate that overlaps no route (docker-compose.network.yml). Removing the network
# removes the containers of this stack too, never their data (folders next to this file).
project_network() { # the id of this stack's network, when it exists
  docker network ls -q --no-trunc --filter "label=com.docker.compose.project=$1" \
    --filter "label=com.docker.compose.network=default" 2>/dev/null | head -n 1
}
route_over() { # network, bridge to leave out -> the first route that overlaps it ("NETWORK DEVICE")
  local to rest device
  while read -r to rest; do
    case $to in ""|default|*[!0-9./]*) continue ;; */*) ;; *) to="$to/32" ;; esac
    valid_cidr "$to" || continue
    if [ "${to#*/}" -lt 2 ]; then continue; fi # 0.0.0.0/1 and 128.0.0.0/1: a VPN's way of writing "default"
    device=$(printf '%s\n' "$rest" | sed -n 's/.*dev \([^ ]*\).*/\1/p')
    if [ -n "$2" ] && [ "$device" = "$2" ]; then continue; fi
    if cidr_overlap "$1" "$to"; then printf '%s %s' "$to" "${device:-?}"; return 0; fi
  done <<EOF
$routes
EOF
  return 1
}
remove_network() { # with the containers of this stack; their data stays
  docker compose down --remove-orphans >/dev/null 2>&1 \
    || warn "could not remove the old network; run docker compose down, then install.sh again."
}
check_network() {
  local project id subnet clash candidate picked=""
  command -v ip >/dev/null 2>&1 || return 0
  project=$(docker compose config 2>/dev/null | sed -n 's/^name: *//p' | head -n 1)
  [ -n "$project" ] || return 0
  id=$(project_network "$project")
  if [ -z "$id" ]; then
    docker compose up --no-start >/dev/null 2>&1 || true
    id=$(project_network "$project")
  fi
  [ -n "$id" ] || return 0
  subnet=$(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' "$id" 2>/dev/null || true)
  subnet=${subnet%% *}
  valid_cidr "$subnet" || return 0
  routes=$(ip -4 route 2>/dev/null || true)
  if [ -n "$opt_subnet" ]; then
    if [ "$subnet" != "$opt_subnet" ]; then
      say "Moving the containers to the network $opt_subnet (it was $subnet) ..."
      remove_network
    fi
    if clash=$(route_over "$opt_subnet" "br-${id:0:12}"); then
      warn "--subnet $opt_subnet overlaps the route ${clash% *} (${clash#* }) of this computer; the containers may have no network."
    fi
    return 0
  fi
  clash=$(route_over "$subnet" "br-${id:0:12}") || return 0
  for candidate in $SUBNET_CANDIDATES; do
    if ! route_over "$candidate" "" >/dev/null; then picked=$candidate; break; fi
  done
  if [ -z "$picked" ]; then
    warn "the containers' network $subnet overlaps the route ${clash% *} (${clash#* }) of this computer (a VPN?) and no free network was found; the containers may have no network. Give one with: bash install.sh --subnet CIDR"
    return 0
  fi
  say "The containers' network $subnet overlaps the route ${clash% *} (${clash#* }) of this computer (a VPN?): they would have no network."
  say "Using $picked instead ($NETWORK_FILE; bash install.sh --subnet CIDR chooses another one)."
  pin_subnet "$picked"
  save_env
  remove_network
}
if [ "$dry_run" = 1 ]; then
  say "+ (Linux: check that no route of this computer, e.g. of a VPN, covers the containers' network; else pin a free one)"
else
  check_network
fi

# ---- TLS inspection: does Node in a container trust what it gets from the internet? ----
# Such a proxy may re-sign only some connections, so one good answer proves nothing: every address is asked several
# times, each time on a new connection and following redirects (to the CDN of the model files), and one certificate
# that Node does not trust is enough. The requests are HEAD requests: nothing is downloaded. Prints "ok",
# "tls CODE HOST" (inspection) or "net CODE" (nothing answered).
tls_check_js() {
  cat <<'EOF'
const https = require("https");
const urls = process.argv.slice(1);
const untrusted = /CERT|SELF_SIGNED|UNABLE_TO|SIGNATURE|ISSUER|ALTNAME|INVALID_CA/;
const ask = (url, hops) => new Promise((done) => {
  const fail = (error) => done({ code: String((error && (error.code || error.message)) || "error"), host: new URL(url).host });
  try {
    const request = https.request(url, { method: "HEAD", agent: false, timeout: 10000 }, (response) => {
      response.resume();
      const to = response.headers.location;
      if (to && response.statusCode >= 300 && response.statusCode < 400 && hops > 0) done(ask(new URL(to, url).href, hops - 1));
      else done({ code: "ok" });
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", fail);
    request.end();
  } catch (error) {
    fail(error);
  }
});
(async () => {
  let answered = 0;
  let last = "error";
  for (let round = 0; round < 5; round += 1) {
    for (const url of urls) {
      const result = await ask(url, 5);
      if (result.code === "ok") answered += 1;
      else if (untrusted.test(result.code)) return console.log("tls " + result.code + " " + result.host);
      else last = result.code;
    }
    if (answered === 0) break;
  }
  console.log(answered > 0 ? "ok" : "net " + last.split(" ").join("_"));
})();
EOF
}
tls_check() {
  local urls=$TLS_CHECK_URLS
  if [ -n "$ollama_pulls" ]; then urls="$urls $TLS_CHECK_OLLAMA_URL"; fi
  docker compose run --rm --no-deps -T --entrypoint node backend -e "$(tls_check_js)" $urls 2>/dev/null | tail -n 1 || true
}
host_ca_bundle() { # this computer's full CA bundle
  local f
  if [ "$(uname -s)" = Darwin ]; then
    if security find-certificate -a -p /Library/Keychains/System.keychain \
      /System/Library/Keychains/SystemRootCertificates.keychain > ca-bundle.pem 2>/dev/null && [ -s ca-bundle.pem ]; then
      printf '%s' ./ca-bundle.pem
      return 0
    fi
    return 1
  fi
  for f in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/ca-bundle.pem \
    /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem /etc/ssl/cert.pem; do
    if [ -s "$f" ]; then printf '%s' "$f"; return 0; fi
  done
  return 1
}
if [ "$opt_no_ca" = 0 ] && [ -z "$(env_get EXTRA_CA_CERTS)" ]; then
  if [ "$dry_run" = 1 ]; then
    say "+ (check from a container, several times per address, whether a TLS-inspecting proxy re-signs HTTPS)"
  else
    say "Checking whether this network inspects TLS ..."
    result=$(tls_check)
    case $result in
      ok) ;;
      "tls "*)
        tls_host=${result##* }
        tls_code=${result#tls }
        tls_code=${tls_code%% *}
        if bundle=$(host_ca_bundle); then
          say ""
          say "TLS inspection found: a container does not trust the certificate of $tls_host ($tls_code)."
          ask "Give the containers this computer's CA bundle ($bundle)? [Y/n] " Y
          case $REPLY in
            [Nn]*) warn "model downloads from the containers will fail; bash install.sh --ca-bundle FILE adds it later." ;;
            *)
              env_set EXTRA_CA_CERTS "$bundle"
              ca_file_on
              save_env
              result=$(tls_check)
              if [ "$result" = ok ]; then say "Containers trust it now (docker-compose.ca.yml is on)."
              else warn "still failing with the CA bundle (${result:-no answer}); is the company CA in $bundle? Give the right file with: bash install.sh --ca-bundle FILE"; fi
              ;;
          esac
        else
          warn "TLS inspection found ($tls_host: $tls_code), but no CA bundle was found on this computer. Export the company CA to a file and run: bash install.sh --ca-bundle FILE"
        fi
        ;;
      *) warn "a container could not reach huggingface.co (${result:-no answer}); model downloads may fail. Check the internet connection and run install.sh again." ;;
    esac
  fi
fi

# ---- start ----
run docker compose up -d \
  || die "docker compose up failed (see above). A port that is in use: set BACKEND_HOST_PORT / CHROMA_HOST_PORT in .env. Then run install.sh again."
port=$(env_get BACKEND_HOST_PORT)
port=${port:-3010}
wait_for_backend() { # three minutes at most, also when a connection hangs instead of being refused
  local i=0 deadline=$((SECONDS + 180))
  while [ $i -lt 90 ] && [ "$SECONDS" -lt "$deadline" ]; do
    if curl -fsS -m 3 -o /dev/null "http://localhost:$port/health" 2>/dev/null; then return 0; fi
    sleep 2
    i=$((i + 1))
  done
  return 1
}
# Linux: when this computer routes the backend container's address somewhere else than to Docker (a VPN whose routes
# cover the network Docker chose), the containers have no internet and their ports do not answer. Prints
# "ADDRESS DEVICE" in that case.
network_clash() {
  local id address device
  command -v ip >/dev/null 2>&1 || return 1
  id=$(docker compose ps -q backend 2>/dev/null | head -n 1)
  [ -n "$id" ] || return 1
  address=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$id" 2>/dev/null)
  address=${address%% *}
  [ -n "$address" ] || return 1
  device=$(ip route get "$address" 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n 1)
  case $device in ""|br-*|docker*) return 1 ;; esac
  printf '%s %s' "$address" "$device"
}
backend_up=1
if [ "$dry_run" = 1 ]; then
  say "+ (wait for http://localhost:$port/health)"
elif ! wait_for_backend; then
  backend_up=0
  warn "the backend did not answer on http://localhost:$port within 3 minutes; see docker compose logs backend."
fi

# ---- Ollama on this computer must be reachable from the containers ----
ollama_reachable() {
  docker compose exec -T backend node -e \
    "fetch('http://host.docker.internal:11434/api/version',{signal:AbortSignal.timeout(5000)}).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))" \
    >/dev/null 2>&1
}
if [ "$ollama_where" = host ]; then
  if [ "$dry_run" = 1 ]; then
    say "+ (check that Ollama on this computer answers the containers at http://host.docker.internal:11434)"
  elif ! host_ollama_up; then
    warn "Ollama is not running on this computer (http://localhost:11434). Start it and run install.sh again."
  elif ! ollama_reachable; then
    cat >&2 <<'EOF'

Ollama runs on this computer, but the containers cannot reach it (http://host.docker.internal:11434).
By default Ollama listens on 127.0.0.1 only. Let it listen on all addresses with OLLAMA_HOST=0.0.0.0:
  Linux (systemd):   sudo systemctl edit ollama
                     add the two lines  [Service]  and  Environment="OLLAMA_HOST=0.0.0.0"
                     sudo systemctl restart ollama
  macOS (the app):   launchctl setenv OLLAMA_HOST 0.0.0.0   then quit and start Ollama again
  ollama serve:      OLLAMA_HOST=0.0.0.0 ollama serve
Port 11434 is then open to your network as well; close it in the firewall if needed. Then run install.sh again.
EOF
  else
    say "Ollama on this computer answers the containers."
  fi
fi

# ---- models ----
failed=""
# Only the models that were chosen are downloaded. A chosen built-in model: its files go into ./models/<model> now,
# with curl (which trusts what this computer trusts), so the setup page shows it as installed and the first indexing
# does not wait for a download. A file gets its name when it is complete; one that is there already is kept. A
# built-in model that was not chosen is not fetched here: the backend downloads it when a collection first uses it.
download_builtin_model() {
  local model=$1 file target
  for file in $BUILTIN_MODEL_FILES; do
    target="models/$model/$file"
    if [ "$dry_run" = 1 ]; then
      say "+ curl -fL -o $target $MODEL_FILES_URL/$model/resolve/main/$file"
      continue
    fi
    if [ -s "$target" ]; then continue; fi
    if ! mkdir -p "${target%/*}" 2>/dev/null || [ ! -w "${target%/*}" ]; then
      warn "cannot write to ./${target%/*} (made by Docker for another user?). Run: sudo chown -R $(id -un) models, then install.sh again; without it the model is downloaded on its first use."
      return 1
    fi
    say "  $file"
    if ! curl -fL --retry 3 $curl_progress -o "$target.part" "$MODEL_FILES_URL/$model/resolve/main/$file"; then
      rm -f "$target.part"
      warn "could not download $file from $MODEL_FILES_URL (see above); without it the model is downloaded on its first use."
      return 1
    fi
    mv "$target.part" "$target" || return 1
  done
}
if [ -n "$builtin_models" ]; then
  if [ -t 1 ]; then curl_progress="-#"; else curl_progress="-sS"; fi
  for m in $builtin_models; do
    say ""
    say "Downloading the built-in model $m into ./models (once) ..."
    download_builtin_model "$m" || failed="$failed $m"
  done
fi
if [ -n "$ollama_pulls" ]; then
  say ""
  say "Downloading the Ollama models:$ollama_pulls"
  if [ -t 0 ] && [ -t 1 ]; then exec_tty=""; else exec_tty="-T"; fi
  if [ "$ollama_where" = docker ]; then
    if [ "$dry_run" = 0 ]; then
      i=0
      until docker compose exec -T ollama ollama list >/dev/null 2>&1; do
        i=$((i + 1))
        if [ $i -ge 30 ]; then warn "Ollama did not start; see docker compose logs ollama."; break; fi
        sleep 2
      done
    fi
    for m in $ollama_pulls; do
      run docker compose exec $exec_tty ollama ollama pull "$m" || failed="$failed $m"
    done
  elif [ "$dry_run" = 1 ] || host_ollama_up; then
    for m in $ollama_pulls; do
      if command -v ollama >/dev/null 2>&1; then
        run ollama pull "$m" || failed="$failed $m"
      else
        run curl -fsS -X POST http://localhost:11434/api/pull -d "{\"model\":\"$m\",\"stream\":false}" || failed="$failed $m"
      fi
    done
  else
    failed="$failed$ollama_pulls"
  fi
fi
if [ -n "$failed" ]; then warn "not downloaded:$failed (run install.sh again to retry)."; fi

# ---- done ----
if [ "$dry_run" = 1 ]; then
  say ""
  say "--- .env (dry run: not written) ---"
  cat "$ENV_WORK"
  say "--- end of .env ---"
  exit 0
fi
if [ "$backend_up" = 0 ]; then
  if clash=$(network_clash); then
    die "this computer sends the backend container's address (${clash% *}) to ${clash#* } instead of to Docker: the routes of a VPN cover the network Docker chose, so the containers have no internet and their ports do not answer. Disconnect the VPN, or give this stack a network the VPN does not use: bash install.sh --subnet 10.213.77.0/24 (any network that no line of 'ip -4 route' covers)."
  fi
  die "the containers were started, but the backend does not answer on http://localhost:$port. See docker compose ps and docker compose logs backend, then run install.sh again."
fi
say ""
say "RAGStation is running. Vector databases: ${chosen// /, }."
if [ -n "$model_labels" ]; then say "Embedding models: $model_labels."; fi
if [ -n "$chat_labels" ]; then say "Chat models: $chat_labels (in Ollama; the setup page after the first sign-in turns written answers on)."; fi
setup_state=$(curl -fsS -m 5 "http://localhost:$port/v1/admin/setup" 2>/dev/null || true)
case $setup_state in
  *'"required":true'*)
    code=$(docker compose logs --no-color backend 2>/dev/null | LC_ALL=C grep -Eo '[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){4}' | tail -n 1 || true)
    say "Open http://localhost:$port/admin and create the first admin with this setup code: ${code:-(docker compose logs backend shows it)}"
    ;;
  *) say "Open http://localhost:$port/admin and sign in." ;;
esac
