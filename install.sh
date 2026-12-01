#!/usr/bin/env bash
# RAGStation installer for macOS and Linux (bash 3.2 or newer, Docker with Compose 2.20 or newer).
#
# Asks which vector databases and embedding models you want, writes .env next to docker-compose.yml, starts only what
# you chose, downloads the Ollama models and prints the setup code of the first admin. Run it again to add a database
# or a model; it keeps what is installed. `bash install.sh --help` lists the options.
# shellcheck disable=SC2086 # the space-separated lists are split on purpose (globbing is off: set -f)
set -euo pipefail
set -f

STORES_ALL="chroma qdrant pgvector weaviate milvus lancedb"
# Databases with a container of their own; each has a compose profile of the same name. Chroma has no profile (it runs
# unless CHROMA_REPLICAS=0) and LanceDB runs inside the backend.
CONTAINER_STORES="qdrant pgvector weaviate milvus"
MANAGED_PROFILES="qdrant pgvector weaviate milvus ollama"
OLLAMA_DOCKER_URL="http://ollama:11434/v1"
OLLAMA_HOST_URL="http://host.docker.internal:11434/v1"
TLS_CHECK_URL="https://huggingface.co/api/models?limit=1"

usage() {
  cat <<'EOF'
Usage: bash install.sh [options]

Without options it asks. Options answer the questions in advance:

  --stores LIST      vector databases, names or numbers (e.g. 1,3 or chroma,pgvector):
                     1 chroma, 2 qdrant, 3 pgvector, 4 weaviate, 5 milvus, 6 lancedb
  --models LIST      embedding models, numbers or names from the list (e.g. 1,2); none = no model
  --ollama WHERE     docker (Ollama in a container, CPU) or host (the Ollama already running on this computer)
  --ca-bundle FILE   give the containers this CA bundle (networks with TLS inspection)
  --no-ca            do not check for TLS inspection
  --build            build the backend image from this folder (a clone of the repository) instead of pulling it;
                     on a VPN whose routes clash with Docker's network: BUILDX_BUILDER=default bash install.sh --build
  --yes              ask nothing: what is not given keeps its current value, else the default
  --dry-run          print the .env and the commands instead of writing and running them
  --list-models      print the model list (tab-separated) and exit
  -h, --help         this text

A database is never removed: one installed before stays installed (its collections need it).
EOF
}

say() { printf '%s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
contains() { case " $1 " in *" $2 "*) return 0 ;; esac; return 1; }
join_by() { local IFS=$1; shift; printf '%s' "$*"; }
split_list() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr ',;' '  '; }

opt_stores="" opt_models="" opt_ollama="" opt_ca="" opt_no_ca=0 opt_build=0 opt_yes=0 dry_run=0 list_models=0
while [ $# -gt 0 ]; do
  case $1 in
    --stores) opt_stores=${2:?--stores needs a list}; shift 2 ;;
    --stores=*) opt_stores=${1#*=}; shift ;;
    --models) opt_models=${2:?--models needs a list}; shift 2 ;;
    --models=*) opt_models=${1#*=}; shift ;;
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

env_backed_up=0
save_env() {
  [ "$dry_run" = 0 ] || return 0
  if [ -f "$ENV_FILE" ]; then
    cmp -s "$ENV_WORK" "$ENV_FILE" && return 0
    if [ "$env_backed_up" = 0 ]; then cp "$ENV_FILE" "$ENV_FILE.bak"; env_backed_up=1; fi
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
  if [ -n "$installed" ]; then say "  Installed: $(join_by , $installed)"; fi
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
  while :; do
    ask "> " 1
    if parse_models "$REPLY"; then break; fi
    if [ "$opt_yes" = 1 ] || [ ! -t 0 ]; then die "check the models."; fi
  done
fi
ollama_models=""
model_labels=""
for i in $PARSED_MODELS; do
  model_labels="$model_labels ${M_LABEL[$i]}"
  if [ "${M_PROVIDER[$i]}" = ollama ]; then ollama_models="$ollama_models ${M_MODEL[$i]}"; fi
done

# ---- Ollama: in Docker or on this computer ----
host_ollama_up() { curl -fsS -m 2 -o /dev/null http://localhost:11434/api/version 2>/dev/null; }
current_ollama_url=$(env_get RAG_OLLAMA_URL)
ollama_where=$opt_ollama
if [ -z "$ollama_where" ] && [ -n "$ollama_models" ]; then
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
if contains "$chosen" chroma; then env_set CHROMA_REPLICAS 1; else env_set CHROMA_REPLICAS 0; fi
if contains "$chosen" pgvector && [ -z "$(env_get PGVECTOR_PASSWORD)" ]; then
  env_set PGVECTOR_PASSWORD "$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
fi
case $ollama_where in
  docker) env_set RAG_OLLAMA_URL "$OLLAMA_DOCKER_URL" ;;
  host) env_set RAG_OLLAMA_URL "$OLLAMA_HOST_URL" ;;
esac

ca_file_on() { # docker-compose.ca.yml joins the compose files (and an override file keeps being read)
  local files
  files=$(env_get COMPOSE_FILE)
  if [ -z "$files" ]; then
    files=docker-compose.yml
    if [ -f docker-compose.override.yml ]; then files="$files:docker-compose.override.yml"; fi
  fi
  case ":$files:" in *:docker-compose.ca.yml:*) ;; *) files="$files:docker-compose.ca.yml" ;; esac
  env_set COMPOSE_FILE "$files"
  env_set COMPOSE_PATH_SEPARATOR ":"
}
if [ -n "$opt_ca" ]; then
  case $opt_ca in /*) ;; *) opt_ca="$orig_pwd/$opt_ca" ;; esac
  [ -s "$opt_ca" ] || die "CA bundle not found or empty: $opt_ca"
  env_set EXTRA_CA_CERTS "$opt_ca"
  ca_file_on
elif [ -n "$(env_get EXTRA_CA_CERTS)" ]; then
  ca_file_on
fi

if [ "$dry_run" = 0 ]; then mkdir -p data models; fi
save_env

# ---- images ----
say ""
say "Vector databases: ${chosen// /, }. Downloading the images ..."
if [ "$opt_build" = 1 ]; then
  [ -f Dockerfile ] || die "--build needs a clone of the repository (there is no Dockerfile here)."
  image=$(sed -n 's/^[[:space:]]*image:[[:space:]]*\([^[:space:]]*ragstation[^[:space:]]*\).*/\1/p' docker-compose.yml | head -n 1)
  run docker build --network host --tag "$image" .
  run docker compose pull --ignore-buildable || warn "some images could not be downloaded; docker compose up tries again."
else
  run docker compose pull || warn "some images could not be downloaded; docker compose up tries again."
fi

# ---- TLS inspection: does Node in a container trust what it gets from the internet? ----
tls_check() { # prints "ok" or the error code
  local js
  js="fetch('$TLS_CHECK_URL',{method:'HEAD',signal:AbortSignal.timeout(15000)}).then(()=>console.log('ok'),(e)=>console.log((e.cause&&e.cause.code)||e.name||'error'))"
  docker compose run --rm --no-deps -T --entrypoint node backend -e "$js" 2>/dev/null | tail -n 1 || true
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
    say "+ (check from a container whether $TLS_CHECK_URL is re-signed by a TLS-inspecting proxy)"
  else
    result=$(tls_check)
    case $result in
      ok) ;;
      *CERT*|*SELF_SIGNED*|*UNABLE_TO*|*SIGNATURE*)
        if bundle=$(host_ca_bundle); then
          say ""
          say "TLS inspection found: a container does not trust $TLS_CHECK_URL ($result)."
          ask "Give the containers this computer's CA bundle ($bundle)? [Y/n] " Y
          case $REPLY in
            [Nn]*) warn "model downloads from the containers will fail; bash install.sh --ca-bundle FILE adds it later." ;;
            *)
              env_set EXTRA_CA_CERTS "$bundle"
              ca_file_on
              save_env
              result=$(tls_check)
              if [ "$result" = ok ]; then say "Containers trust it now (docker-compose.ca.yml is on)."
              else warn "still failing with the CA bundle ($result); is the company CA in $bundle?"; fi
              ;;
          esac
        else
          warn "TLS inspection found ($result), but no CA bundle on this computer; see docker-compose.ca.yml."
        fi
        ;;
      *) warn "a container could not reach $TLS_CHECK_URL (${result:-no answer}); downloads may fail." ;;
    esac
  fi
fi

# ---- start ----
run docker compose up -d
port=$(env_get BACKEND_HOST_PORT)
port=${port:-3010}
wait_for_backend() {
  local i=0
  while [ $i -lt 90 ]; do
    if curl -fsS -m 3 -o /dev/null "http://localhost:$port/health" 2>/dev/null; then return 0; fi
    sleep 2
    i=$((i + 1))
  done
  return 1
}
if [ "$dry_run" = 1 ]; then
  say "+ (wait for http://localhost:$port/health)"
elif ! wait_for_backend; then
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
if [ -n "$ollama_models" ]; then
  say ""
  say "Downloading the Ollama models:$ollama_models"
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
    for m in $ollama_models; do
      run docker compose exec $exec_tty ollama ollama pull "$m" || failed="$failed $m"
    done
  elif [ "$dry_run" = 1 ] || host_ollama_up; then
    for m in $ollama_models; do
      if command -v ollama >/dev/null 2>&1; then
        run ollama pull "$m" || failed="$failed $m"
      else
        run curl -fsS -X POST http://localhost:11434/api/pull -d "{\"model\":\"$m\",\"stream\":false}" || failed="$failed $m"
      fi
    done
  else
    failed=$ollama_models
  fi
  if [ -n "$failed" ]; then warn "not downloaded:$failed (run install.sh again to retry)."; fi
fi

# ---- done ----
if [ "$dry_run" = 1 ]; then
  say ""
  say "--- .env (dry run: not written) ---"
  cat "$ENV_WORK"
  say "--- end of .env ---"
  exit 0
fi
say ""
say "RAGStation is running. Vector databases: ${chosen// /, }."
if [ -n "$model_labels" ]; then say "Embedding models:$model_labels (the built-in one downloads on its first use)."; fi
setup_state=$(curl -fsS -m 5 "http://localhost:$port/v1/admin/setup" 2>/dev/null || true)
case $setup_state in
  *'"required":true'*)
    code=$(docker compose logs --no-color backend 2>/dev/null | LC_ALL=C grep -Eo '[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){4}' | tail -n 1 || true)
    say "Open http://localhost:$port/admin and create the first admin with this setup code: ${code:-(docker compose logs backend shows it)}"
    ;;
  *) say "Open http://localhost:$port/admin and sign in." ;;
esac
