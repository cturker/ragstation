# Configuration

One server serves one organisation: the admin is the server's owner. Settings live in two places, with one rule: **`.env` is the machine; the admin panel is everything else.**

1. **`.env`** (or the process environment): the machine the server runs on (port, the vector databases and their addresses, folders, CPU threads). Set once at install, read at start; a change needs a restart. Every variable is optional.
2. **The admin panel** (**Settings**, **Users**, **Embedding services**, **Chat services**, **Use in your app**): everything else. It is stored in the registry (`data/registry.sqlite`) and applies at once, without a restart.

There is no config file. Every setting has a default, so a fresh server runs without any setup; the first start only asks you to create the first admin (see [admin_auth.md](./admin_auth.md)).

## The machine: `.env`

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `RAG_PORT` | `3010` | HTTP port of the backend |
| `RAG_REGISTRY_PATH` | `data/registry.sqlite` | SQLite registry: collections, jobs, users, settings, logs |
| `RAG_CHROMA_URL` | `http://localhost:8000` | Chroma address (`http://chroma:8000` in Docker, set by `docker-compose.yml`) |
| `RAG_EMBEDDING_CACHE_DIR` | `models` | Where the built-in embedding model is downloaded; the reranker model and the [retrieval models](./admin_api_endpoints.md#retrieval-models) added in the panel are stored here too |
| `RAG_EMBEDDING_BUILTIN_THREADS` | `0` | CPU threads of the built-in model; `0` = automatic |
| `RAG_SAMPLE_COLLECTION` | `true` | `false` skips the "Sample documents" collection. On a new install it is created when the first admin finishes the setup page, with the defaults chosen there; installs from before that page get it on the very first start |
| `RAG_SOURCE_FOLDERS_DIR` | empty | Root of the server folders a collection can read instead of uploads (folder sources). Empty = the feature is off. Only admins choose a subfolder, and only inside this root; it is read, never written |
| `RAG_TRUST_PROXY` | empty | Behind a reverse proxy: which proxies' `X-Forwarded-For` names the client. Empty = off (the address is the one that connects). A number = that many proxies in front (`1`); otherwise a comma-separated list of `loopback`, `linklocal`, `uniquelocal`, addresses or CIDR ranges. `true` and `/0` ranges are refused, and a wrong value stops the server. See [Behind a reverse proxy](#behind-a-reverse-proxy) |
| `RAG_VECTOR_STORES` | `chroma` | The vector databases installed on this server, a comma list of `chroma`, `qdrant`, `pgvector`, `weaviate`, `milvus`, `lancedb`; the first one is the fallback default (new collections get the default chosen on the setup page or under Settings). See [vector databases](#vector-databases) |
| `RAG_QDRANT_URL` | none | Qdrant's REST address, e.g. `http://localhost:6333` (required when `qdrant` is listed) |
| `RAG_QDRANT_API_KEY` | none | Qdrant API key, when the server requires one |
| `RAG_PGVECTOR_URL` | none | PostgreSQL connection string with the pgvector extension, e.g. `postgres://rag:password@localhost:5432/rag` (required when `pgvector` is listed) |
| `RAG_WEAVIATE_URL` | none | Weaviate's REST address, e.g. `http://localhost:8080` (required when `weaviate` is listed) |
| `RAG_WEAVIATE_GRPC_URL` | the REST host, port `50051` | Weaviate's gRPC address, e.g. `http://localhost:50051` |
| `RAG_MILVUS_ADDRESS` | none | Milvus's gRPC address, e.g. `localhost:19530` (required when `milvus` is listed) |
| `RAG_MILVUS_TOKEN` | none | Milvus credentials as `user:password`, or a Zilliz Cloud API key |
| `RAG_LANCEDB_DIR` | `data/lancedb` | The folder of the embedded LanceDB store (no server needed) |
| `RAG_OLLAMA_URL` | none | An Ollama server's address, with or without `/v1`, e.g. `http://localhost:11434` (`install.sh` writes it). The setup page after the first admin asks it which models it has and offers the embedding models of `catalog/embedding-models.json` that are pulled into it (the others with their `ollama pull` command); choosing one adds this Ollama as an embedding service named **Ollama**, once. An Ollama that does not answer is a note on that page. Collections never read this variable: they use Ollama through that embedding service (or a chat service) |

Docker-only variables, read by `docker-compose.yml`: `BACKEND_HOST_PORT` (default `3010`), `CHROMA_HOST_PORT` (default `8000`), `RAG_SOURCE_FOLDERS_HOST_DIR` (default `./source-folders`, the host folder mounted as the root of the server folders) and the choice of vector databases below ([Vector databases, Ollama and a company CA](#vector-databases-ollama-and-a-company-ca-docker)).

An empty variable counts as unset. A relative path is resolved from the folder the server starts in (the project root for the npm scripts).

Where `.env` is read:

- **Docker**: the `.env` next to `docker-compose.yml`. the install steps download it as `.env` (the release asset `env.example`, a copy of [.env.example](../.env.example), which lists the variables; in a clone, copy that file), or `install.sh` writes it. Fill in what you need and run `docker compose up -d` again. Only `RAG_EMBEDDING_BUILTIN_THREADS`, `RAG_SAMPLE_COLLECTION`, `RAG_VECTOR_STORES`, `RAG_OLLAMA_URL` and the host ports reach the server this way; `docker-compose.yml` sets the database addresses (`RAG_CHROMA_URL`, `RAG_QDRANT_URL`, ...) and `RAG_SOURCE_FOLDERS_DIR` itself, and `RAG_PORT`, `RAG_REGISTRY_PATH`, `RAG_EMBEDDING_CACHE_DIR` and `RAG_SOURCE_FOLDERS_DIR` in `.env` are ignored under Docker. Inside a container, `localhost` is the container itself: use `host.docker.internal` for services running on your computer.
- **Without Docker**: `npm run dev`, `npm start`, `npm run index` and `npm run admin:reset-password` read a `.env` in the project folder (`--env-file-if-exists=.env`, Node 22.9 or newer). Without a `.env` file the defaults are used.

`RAG_EMBEDDING_BUILTIN_THREADS` sets how many CPU threads the built-in model uses for one inference call (onnxruntime intra-op threads). `0` means automatic (values up to 256 are accepted, a higher one stops the server): half of the available CPUs, at least 1 and at most 8 (6 on a 12-thread machine). In a container the CPU limit counts (cgroup v2 `cpu.max` or cgroup v1 `cpu.cfs_quota_us`/`cpu.cfs_period_us`, so `--cpus 2` gives 1 thread); without a limit, or on Windows and macOS, it is the machine's CPU count. Without a limit onnxruntime uses every core, which competes with the HTTP thread, the document parsing worker and Chroma. A number above 0 is used as given; it is read when the model starts, so a change needs a restart. The effective value is shown as `threads` in `GET /v1/admin/runtime` and as `builtinThreads` in `GET /v1/admin/server-info`. It has no effect on external (`openai-compatible`) embedding services.

### Vector databases

Only the stores listed in `RAG_VECTOR_STORES` are installed: the API lists only these (`GET /v1/admin/server-info` `vectorStores`, `GET /v1/admin/vector-stores`), and a collection can use only one of them. Each collection uses one store, chosen when it is created (the tenant's default store, chosen on the setup page or under Settings, is preselected, else the first listed one; `vectorStoreId` in the API, **Vector DB** in the collection editor, shown when two or more are installed) and changeable later: a change takes effect with the next re-index, which copies the stored vectors from the old store into the new one (nothing is embedded again).

- Unset or empty: `chroma` only, at `RAG_CHROMA_URL` (as in every earlier version).
- Duplicates are dropped and the order is kept. An unknown name, or a listed store without its address variable (`RAG_QDRANT_URL`, `RAG_PGVECTOR_URL`, `RAG_WEAVIATE_URL`, `RAG_MILVUS_ADDRESS`), stops the server at start with a message that says what to set. A store that is not listed needs no address, even when its variable is set.
- A store's client is loaded on its first use, so a store that is listed but never used costs nothing.
- Passwords in addresses (`postgres://user:password@...`) and the API keys and tokens are never returned by the API or shown in the panel: addresses are reported with `***` in their place.
- Removing a store from the list while collections still use it does not delete anything: their searches answer `503 VECTOR_STORE_NOT_INSTALLED` (a blocker in `GET /ready`), their retired indexes wait in `cleanup_failed`, and moving them to an installed store re-embeds everything (the re-index cannot read their stored vectors: `fullReason` `active_index_unreadable`). Add the store back to recover.
- With Docker, `docker-compose.yml` passes these variables and runs only the databases you chose; `install.sh` writes the choice (next section).

### Vector databases, Ollama and a company CA (Docker)

`install.sh` (macOS, Linux) and its twin `install.ps1` (Windows) ask which vector databases, embedding models and (optional) chat models you want and write these variables to `.env`; you can also set them by hand and run `docker compose up -d`. Only the databases you choose run, and only their images are downloaded: each database with a container has a compose profile of its name, and Chroma runs unless `docker-compose.no-chroma.yml` is among the compose files (`COMPOSE_FILE`).

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `RAG_VECTOR_STORES` | `chroma` | The vector databases the backend offers, comma-separated: `chroma`, `qdrant`, `pgvector`, `weaviate`, `milvus`, `lancedb` |
| `COMPOSE_PROFILES` | none | The containers Docker starts besides the backend and Chroma: `qdrant`, `pgvector`, `weaviate`, `milvus`, `ollama` |
| `PGVECTOR_PASSWORD` | none | Password of the pgvector database; `install.sh` makes a random one. The database keeps the password of its first start |
| `RAG_OLLAMA_URL` | none | The Ollama `install.sh` set up, as the backend container sees it: `http://ollama:11434/v1` (in Docker) or `http://host.docker.internal:11434/v1` (on this computer). The setup page offers the embedding models pulled into it |
| `EXTRA_CA_CERTS` | none | Networks with TLS inspection: a PEM file with the company CA (this computer's CA bundle, or only the company certificate), which `docker-compose.ca.yml` adds to what the containers trust |
| `COMPOSE_FILE`, `COMPOSE_PATH_SEPARATOR` | `docker-compose.yml` | The compose files Docker reads, joined with `:` (the separator). After `docker-compose.yml`: `docker-compose.no-chroma.yml` takes Chroma away (not chosen: no image, no container), `docker-compose.ca.yml` turns the CA bundle on, `docker-compose.network.yml` pins the containers' network. Example: `docker-compose.yml:docker-compose.no-chroma.yml:docker-compose.ca.yml` |
| `RAGSTATION_IMAGE` | `ghcr.io/kmkarakaya/ragstation:latest` | The backend image. `bash install.sh --build` builds the folder (a clone of the repository) as `ragstation:local` and writes that name here, so a build of your own never carries the official name; a name of your own that is here already is the tag it builds. Later runs keep it. Remove the line to go back to the official image |

- **Addresses.** `docker-compose.yml` gives the backend each database's address inside the stack: `RAG_CHROMA_URL=http://chroma:8000`, `RAG_QDRANT_URL=http://qdrant:6333`, `RAG_PGVECTOR_URL=postgres://ragstation:<password>@pgvector:5432/ragstation`, `RAG_WEAVIATE_URL=http://weaviate:8080` with `RAG_WEAVIATE_GRPC_URL=http://weaviate:50051`, `RAG_MILVUS_ADDRESS=milvus:19530`, `RAG_LANCEDB_DIR=/app/data/lancedb`. Only Chroma has a port on your computer. Without Docker, set the ones you use in `.env`.
- **Data.** Each database keeps its data next to `docker-compose.yml`: `./chroma_data`, `./qdrant_data`, `./pgvector_data`, `./weaviate_data`, `./milvus_data` (Milvus standalone; give Docker 2 GB of RAM or more for it), LanceDB in `./data/lancedb`, the models of Ollama in Docker in `./ollama_data`.
- **Adding and removing.** Run `bash install.sh` again to add a database or a model; it never removes a database (its collections need it). Such a later run downloads only what you name: the built-in model is the suggestion of the first run only, afterwards Enter (and `--yes` without `--models`) means no new model. An installation from before `install.sh` keeps Chroma: without `RAG_VECTOR_STORES` the backend offers Chroma only, as before.
- **Only what you choose.** The installer downloads nothing before its questions are answered, and never a vector database or an embedding model you did not choose: it pulls only the images of what it will run (the backend, the chosen databases, Ollama only for Ollama models with Ollama in Docker) and only the chosen models. The files of a chosen built-in model are fetched with `curl` from Hugging Face into `./models/<model>`, so the setup page shows it as installed; a built-in model you did not choose is downloaded when a collection first uses it. Ollama models are fetched with `ollama pull`.
- **`.env`.** It holds the pgvector password, so `install.sh` makes it readable by its owner only (mode 600, also a file you made before) and keeps the previous version as `.env.bak` (same mode). Your own lines and comments stay.
- **Ollama on this computer.** The containers reach it at `http://host.docker.internal:11434`. Docker Desktop (macOS, Windows) forwards that to your computer; on Linux, Ollama must listen on more than `127.0.0.1`: set `OLLAMA_HOST=0.0.0.0` (systemd: `sudo systemctl edit ollama`, add `[Service]` and `Environment="OLLAMA_HOST=0.0.0.0"`, then `sudo systemctl restart ollama`). Port 11434 is then open to your network as well. `install.sh` checks this from a container and says what to do.
- **TLS inspection.** A proxy that re-signs HTTPS with a company certificate makes downloads in the containers fail (Hugging Face, the Ollama registry). `install.sh` checks it from a container: it asks Hugging Face, the CDN its model files come from and (for Ollama models) the Ollama registry several times each, because such a proxy may re-sign only some connections, and one certificate the container does not trust is enough. If you agree, it writes your computer's CA bundle to `.env`; `docker-compose.ca.yml` then mounts it for the backend (`NODE_EXTRA_CA_CERTS`) and for Ollama (a folder of its own, named first in `SSL_CERT_DIR`). Both add it to the certificates the container trusts already, so a file with only the company certificate works as well (`bash install.sh --ca-bundle FILE`). TLS verification stays on.
- **Chroma not chosen.** `docker-compose.no-chroma.yml` (in the repository and the release; `install.sh` writes it when it is missing) puts the Chroma service in a profile that nothing turns on, so `docker compose pull` downloads no Chroma image and `docker compose up -d` starts no container. `install.sh` adds the file to `COMPOSE_FILE` when Chroma is not among the chosen databases, and takes it out again when Chroma is chosen later. An `.env` of an earlier installer with `CHROMA_REPLICAS=0` is moved to this file on the next run; the variable is gone. Plain `docker compose up -d` without the installer starts Chroma as before.
- **Chat models (optional).** The third question: "Chat model for written answers (Enter = none: search only)", with the models of `catalog/chat-models.json`. A chosen model is pulled into the same Ollama as the Ollama embedding models (in Docker or on this computer); the setup page then offers it. With none, nothing is pulled and no Ollama is started for chat. Models that were pulled earlier stay.
- **A VPN and the containers' network (Linux).** When a route of this computer (`ip -4 route`, typically of a VPN) covers the network Docker chose for the containers, they have no network: nothing downloads and their ports do not answer. `install.sh` compares the two before it starts the containers; on an overlap it writes `docker-compose.network.yml` with the first network of `10.231.0.0/24` ... `10.239.0.0/24`, `192.168.231.0/24` that no route covers, adds the file to `COMPOSE_FILE` and makes the network again (the containers of this stack are removed and started again, their data stays). `bash install.sh --subnet CIDR` names the network yourself.
- **Options.** `bash install.sh --help`: `--stores`, `--models`, `--chat-models LIST|none`, `--ollama docker|host`, `--ca-bundle FILE`, `--no-ca`, `--build` (build the image from a clone, as `ragstation:local` or as the name `RAGSTATION_IMAGE` has already), `--subnet CIDR`, `--yes`, `--dry-run` (prints the `.env` and the commands, changes nothing).
- **Windows (`install.ps1`).** `powershell -ExecutionPolicy Bypass -File .\install.ps1` runs on Windows PowerShell 5.1 and PowerShell 7 and does what `install.sh` does: the same questions in the same order, the same `.env` (merged: your other lines stay; the previous version is kept as `.env.bak`), the same compose files in `COMPOSE_FILE` (separated by `:`, which `COMPOSE_PATH_SEPARATOR` tells Docker), a database is never removed, and nothing is downloaded that was not chosen. Options: `-Stores`, `-Models`, `-ChatModels LIST|none`, `-Ollama docker|host`, `-CaBundle FILE`, `-NoCa`, `-Build`, `-Yes`, `-DryRun`, `-ListModels`, `-Help`. What differs: files are written as UTF-8 without a byte order mark and with LF line ends; the built-in model is downloaded with `curl.exe`; when TLS inspection is found, the certificates of the Windows stores (trusted roots and intermediate authorities, of the computer and of the user) are exported to `ca-bundle.pem` next to `docker-compose.yml` and `EXTRA_CA_CERTS=./ca-bundle.pem` is written; `-Build` runs `docker build --tag IMAGE .`. The Linux-only parts (the VPN route check with `--subnet`, file modes) have no counterpart.

### Behind a reverse proxy

Behind a proxy (nginx, Caddy, Cloudflare, HTTPS with a domain) every request comes from the proxy's address. Set `RAG_TRUST_PROXY` so the server reads the real client address from `X-Forwarded-For`; it is used for the audit log's `clientIp` and for the [sign-in lockout](./admin_auth.md#sign-in-throttling). Without it, the audit log shows the proxy's address, and the lockout counts every user as the same client. Set it only when a proxy really is in front: otherwise a client could claim any address. Name the proxies as exactly as you can (their number, or their addresses); `true` and ranges that match everything (`/0`) are refused. `docker-compose.yml` passes it on from `.env`.

### Server folders (folder sources)

A collection normally reads the documents uploaded to its own folder. With `RAG_SOURCE_FOLDERS_DIR` set, an admin can instead point a collection at a subfolder of that root; the server only reads it, and a change in the folder is picked up by the folder check (*Folder check interval* below) or by a re-index. Without Docker, set the variable to an existing folder (a relative path starts at the project root). With Docker, `docker-compose.yml` mounts `${RAG_SOURCE_FOLDERS_HOST_DIR:-./source-folders}` into the container as `/app/source-folders`, **read-only**, and sets `RAG_SOURCE_FOLDERS_DIR` to it: put the folders in `./source-folders` next to `docker-compose.yml`, or set `RAG_SOURCE_FOLDERS_HOST_DIR` in `.env` to an existing folder on the host (`C:/Users/<you>/Documents` on Windows, with forward slashes; `/Users/<you>/Documents` on macOS; `/home/<you>/Documents` on Linux), then run `docker compose up -d` again. The panel cannot choose a folder on your computer itself: a browser cannot give a server a folder path, and Docker mounts folders only at start. This is also the safety line: whoever runs the server decides what may be read, and an admin account (or a stolen session) can never reach anything outside that root. Folders created inside the root later appear in the picker at once, without a restart. There is one root: share a folder such as Documents, not a whole user folder (`C:/Users/<you>`, `/home/<you>`), whose application data (`AppData`, browser profiles, saved sign-ins) would then be listed too; hidden folders starting with a dot are left out, but Windows' hidden folders are not hidden inside the container. In a synced folder (OneDrive, iCloud, Dropbox), files that are only online cannot be read; keep them on the device. The API (`sourceFolder`, `GET /v1/admin/source-folders`) is in [admin_api_endpoints.md](./admin_api_endpoints.md); why it is built this way: [architecture.md](./architecture.md#55-indexing-layer).

## Everything else: the admin panel

**Settings** shows every setting by group with its description, unit, limits, default and who changed it last. Everyone who is signed in can read them; admins change them. Save only what changed, or reset one setting to its default. The values are checked as a whole (for example the chunk overlap must stay smaller than the chunk size) and apply at once; waiting index jobs start when you raise the limit of jobs at once. Changes are written to the audit log (`settings_update`, naming the changed settings).

API: `GET /v1/admin/settings` and `PUT /v1/admin/settings`, see [admin_api_endpoints.md](./admin_api_endpoints.md#server-settings).

The card **Defaults for new collections** at the top of Settings sets the vector database (one of those installed on the server) and the embedding model a new collection gets when it names none. They are first chosen on the one-time setup page after the first admin; without a choice they are the built-in model and the first installed database. API: [collection defaults and the setup wizard](./admin_api_endpoints.md#defaults-for-new-collections-and-the-setup-wizard).

| Group | Setting (key) | Default | Range / meaning |
| ----- | ------------- | ------- | --------------- |
| Apps & websites | Public address (`publicBaseUrl`) | empty | The address apps and websites reach the server at, e.g. `https://rag.example.com` behind a proxy; http or https, no query. Written into the code samples (`GET /v1/admin/collections/:id/snippets`) and used to recognise the server's own pages (CORS). Empty: the `Host` of each request, which behind a proxy or a domain may be the wrong address |
| Apps & websites | Public API needs an access key (`requireAccessKey`) | **on** | On: every `/v1/rag` request needs a collection access key or an admin session. Off: anyone who can reach the server reads every collection of any tenant with just an `x-tenant-id` header; fine on your own computer or a closed network, not on the internet. While it is off, the access key list and the code samples warn with `ACCESS_KEY_NOT_REQUIRED`. How keys and CORS work: [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors) |
| Load | Longest wait in a queue (`queueTimeoutMs`) | 30000 ms | 1000 to 600000. A search or an answer waits at most this long for its embedding model or chat service, then 503 `MODEL_BACKPRESSURE` with `Retry-After` ([details](./concurrency.md#what-you-can-rely-on)) |
| Load | Index jobs at once (`maxConcurrentIndexJobs`) | 2 | 1 to 32. More jobs wait (`queued`) |
| Load | Requests per minute (`rateLimitPerMinute`) | 60 | 0 to 100000; 0 turns the limit off. Per user, collection and operation; an access key has its own limit |
| Load | Step timeout (`stepTimeoutMs`) | 180000 ms | 1000 to 3600000. Each step of a search or an answer (embedding, search, generation) |
| Uploads | Largest file (`maxUploadFileSizeMb`) | 50 MB | 1 to 1024. Larger uploads: 413 `FILE_TOO_LARGE` |
| New collections | Chunk size (`chunkSize`) | 500 characters | 50 to 20000 |
| New collections | Chunk overlap (`chunkOverlap`) | 200 characters | 0 to 19999, smaller than the chunk size |
| New collections | Passages per search (`retrievalK`) | 5 | 1 to 50 |
| New collections | Distance threshold (`retrievalDistanceThreshold`) | 1.2 | 0 to 10; passages farther than this are left out |
| New collections | Hybrid search (`hybridSearch`) | **on** | On: a new collection that names no `hybridSearch` also searches by keywords and merges the result with the vector search ([how](./user_api_endpoints.md#hybrid-search)). Applies at once, never needs a re-index |
| New collections | Neighbouring passages (`neighbourPassages`) | **on** | On: a new collection that names no `neighbourPassages` also returns each passage found with the chunks just before and after it, in the same file, for search (Retrieve) and answers (Query; the chat model gets them) (found passages and their order do not change) ([how](./user_api_endpoints.md#neighbouring-passages)). Applies at once, never needs a re-index |
| New collections | Distance metric (`distanceMetric`) | `l2` | `l2`, `cosine` or `ip`; fixed for a collection's index |
| Answers | Temperature (`temperature`) | empty | 0 to 2; empty = the model's default |
| Answers | Longest answer (`maxTokens`) | empty | 1 to 1000000; empty = the model's default |
| Answers | Most passage tokens sent (`maxContextTokens`) | empty | 100 to 10000000; empty = all retrieved passages; the system prompt counts against it, so a long prompt leaves room for fewer passages |
| Housekeeping | Keep replaced indexes (`retiredIndexRetentionMinutes`) | 60 minutes | 5 to 10080. After a re-index the old index is kept this long, then deleted |
| Housekeeping | Keep log entries (`logRetentionDays`) | empty | 1 to 3650; older operational and audit log entries are deleted daily. Empty = keep all |
| Housekeeping | Folder check interval (`folderScanIntervalMinutes`) | 5 minutes | 0 to 1440; 0 = never (re-index by hand). How often collections that read a server folder are checked for changed files and re-indexed ([how](./operations.md#index-lifecycle-and-cleanup)); has no effect while `RAG_SOURCE_FOLDERS_DIR` is not set |
| Housekeeping | Check for new versions (`checkForUpdates`) | **on** | Admins see in the panel when a newer RAGStation release is available. The admin's browser asks GitHub's public releases API (once per page load); the server sends nothing. Off: the panel does not ask |
| Audit log | Keep questions (`auditQuestionText`) | **off** | On: the audit log keeps the question of each query and retrieve (apps, websites and the Playground), the first 500 characters. Questions can contain personal data (GDPR / KVKK). Answers are never kept |
| Audit log | Keep users' addresses and browsers (`auditClientDetails`) | **off** | On: the audit log keeps the IP address and the user agent (first 200 characters) of each request from apps and websites. Personal data. Refused requests, sign-ins and admin actions always keep the address (see [Behind a reverse proxy](#behind-a-reverse-proxy)) |

The "New collections" values are only what a new collection starts with; each collection keeps its own (change it in the collection's settings). The "Answers" values apply to every chat service. A stored value that is no longer valid (for example after an upgrade changed a range) is ignored with a log line and its default is used.

Other things managed in the panel, each with its own API:

- **Users** and the sign-in: [admin_auth.md](./admin_auth.md).
- **Embedding services** and **Chat services**: the connections to an embedding or chat API (Ollama, OpenAI, ...), with their API keys. Added at runtime, stored per tenant, no restart. The built-in model needs no service. Which service and model answer `/query` is chosen under **Chat services**.
- **Use in your app**: access keys and code samples for a collection.

API keys of services are stored in the registry, never returned by the API and redacted from errors.

## Concurrency settings: who sets what

RAGStation serves many collections, users and jobs from one process (how: [concurrency.md](./concurrency.md)). Its concurrency settings are of three kinds:

- **Machine**: `RAG_EMBEDDING_BUILTIN_THREADS` (`.env`, restart). `GET /v1/admin/server-info` returns it as `builtinThreads`.
- **Server-wide, in Settings**: Longest wait in a queue, Index jobs at once, Requests per minute and Step timeout. They apply to every tenant and at once. Admins change them under **Settings** > **Load**.
- **Per service** (`maxParallelRequests`, 1 to 64, default 1): how many requests an external embedding or chat service really handles at once. The admin who adds the service sets it in the panel (**Embedding services**, **Chat services**) or with `POST` / `PATCH /v1/admin/embedding-services` and `/v1/admin/chat-services`; a change applies to the next request, without a restart. RAGStation cannot check the value: with 1 (the default), extra requests wait in RAGStation's queue, where the wait is visible and bounded by the queue wait setting; a value higher than the service really handles moves the wait into the service, where RAGStation cannot see it. For an embedding service it is the number of indexing calls at once, also within a single index job; for a chat service, the number of answers generated at once. Set a chat service's value to what its LLM server really handles (see [Query and the LLM](./concurrency.md#query-and-the-llm)). The built-in model has no such setting: it runs one call at a time with the configured CPU threads.

## Embedding and chat services

No embedding or chat service comes from `.env` any more. Add them in the admin panel (**Embedding services**, **Chat services**) or with `/v1/admin/embedding-services` and `/v1/admin/chat-services`. Which service a new collection gets, the read-only `builtin` entry and how `/query` picks its chat service (`/v1/admin/chat-settings`) are in [Embedding services](./admin_api_endpoints.md#embedding-services) and [Chat services and the chat choice](./admin_api_endpoints.md#chat-services-and-the-chat-choice). In short: a collection that names no embedding uses the default for new collections (above; the built-in model unless an admin chose another one), and `/query` answers only after an admin has chosen a chat service and a model (otherwise 503 `CHAT_NOT_CONFIGURED`; `/retrieve` always works).

See the README, Level 4 and Level 5.

Access keys for apps and websites are created per collection (admin panel: **Use in your app**); see [Access keys](./user_api_endpoints.md#access-keys-websites-and-cors).

## Settings that moved or were removed

If a removed variable is still set (non-empty) or `config/rag.config.yaml` still exists, the server and `npm run index` stop at start with a list naming where each setting went. Remove the variable or the file, set the value in the panel where it applies, and start again. With Docker also remove the `./config` mount from `docker-compose.yml` if you added it. Note that the current `docker-compose.yml` passes only the machine variables into the container, so an old variable left in `.env` is not seen (and not reported) there: take the old values from `.env` and set them in the panel.

| Removed | Now |
| ------- | --- |
| `config/rag.config.yaml`, `RAG_CONFIG_PATH` | Nothing: there is no config file; settings are in the admin panel (Settings) |
| `RAG_PUBLIC_BASE_URL` | Settings > Apps & websites > Public address |
| `RAG_REQUIRE_ACCESS_KEY` | Settings > Apps & websites > Public API needs an access key (on by default) |
| `RAG_QUEUE_TIMEOUT_MS`, `RAG_MAX_CONCURRENT_INDEX_JOBS`, `RAG_RATE_LIMIT_PER_MINUTE` | Settings > Load |
| `RAG_EMBEDDING_PROVIDER`, `RAG_EMBEDDING_MODEL` | Nothing: a new collection that names no embedding uses the default for new collections (Settings; the built-in model unless an admin chose another one) |
| `RAG_EMBEDDING_BASE_URL`, `RAG_EMBEDDING_API_KEY` | Embedding services |
| `RAG_EMBEDDING_MAX_PARALLEL_REQUESTS` | Embedding services (each service's limit) |
| `RAG_CHAT_BASE_URL`, `RAG_CHAT_API_KEY` | Chat services |
| `RAG_CHAT_MODEL` | Chat services (choose a service and a model) |
| `RAG_CHAT_MAX_PARALLEL_REQUESTS` | Chat services (each service's limit) |
| `RAG_ADMIN_SESSION_SECRET` | Nothing: the session secret is made at every start (a restart signs everyone out) |

The `.local/*.secret` files (chat and embedding API keys, session secret) are not read any more. The settings of the old YAML (`adminAuth`, `readiness`, `chat.*`, `collectionDefaults`, `cleanup`, and so on) are gone; the ones that remain are in the Settings table above. `npm run onboard` and `npm run admin:hash-password` are gone: the first admin is created in the browser, and users are managed in the panel.

## Running on another machine

The registry stores no paths, so you can clone or move the repo anywhere and run it from the project root (relative machine paths from `.env` resolve from the folder the server starts in): each collection's uploaded documents are in `data/collections/<collection id>`, worked out from the id. To move a server, copy `data/` (registry and documents) and `models/`; users, settings, services and access keys travel inside the registry.
