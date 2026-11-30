# RAGStation Mimarisi

> RAGStation'ın (eski adları Radar RAG ve Vanilla RAG Backend) mimari gerekçesi. Bu dokümanda "vanilla RAG", retrieval ve generation adımlarını doğrudan birbirine bağlayan temel (textbook) RAG akışının adı olarak kullanılıyor.

## 1. Amaç ve Kapsam

Bu dokümanın amacı iki şeyi aynı yerde birleştirmektir:

1. Vanilla bir RAG backend'in teoride hangi temel bileşenlerden oluştuğunu netleştirmek.
2. Bu teorik mimarinin bu repoda hangi dosyalar ve akışlar ile nasıl implement edildiğini açıklamak.

Bu repo bir "agentic RAG" sistemi değil, bir "Vanilla RAG backend" implementasyonudur.
Buradaki hedef, tek bir kullanıcı sorusunu alıp:

1. uygun belgeleri bulmak,
2. bu belgelerden ilgili parçaları çıkarmak,
3. bu bağlamı LLM'e vermek,
4. cevabı API üzerinden geri döndürmektir.

Bu nedenle mimari kasti olarak basit tutulmuştur. Router, tool orchestration, self-reflection, multi-hop planning veya agent loop yoktur.

## 2. Vanilla RAG Backend Nedir?

Vanilla RAG backend, retrieval ve generation adımlarını doğrudan birbirine bağlayan en temel backend mimarisidir.

En yalın haliyle şu akıştan oluşur:

1. Veri kaynağını oku.
2. Belgeleri modele uygun chunk'lara böl.
3. Chunk'ları embedding'e çevir.
4. Embedding'leri bir vector store'a yaz.
5. Kullanıcı sorusu geldiğinde soruyu embed et.
6. En benzer chunk'ları getir.
7. Bu chunk'ları prompt içinde LLM'e ver.
8. Cevabı istemciye döndür.

Bu yaklaşımda backend'in esas görevi, retrieval ile generation arasındaki sözleşmeyi kurmaktır.

## 3. Bu Reponun Mimari Kararı

Bu repo Vanilla RAG'i backend olarak şu prensiplerle kuruyor:

- HTTP API katmanı ile RAG orkestrasyonu birbirinden ayrılıyor.
- İndeksleme akışı ile query akışı birbirinden ayrılıyor.
- LangChain, retrieval ve model entegrasyon katmanı olarak kullanılıyor.
- Chroma, vector store olarak kullanılıyor.
- Embedding'ler LangChain `Embeddings` arayüzü üzerinden iki provider'dan birinden gelir: `builtin` (varsayılan; `onnx-community/embeddinggemma-2-ONNX`, q8, tokenizer ile ~346 MB, transformers.js v4 ile backend process'i içinde CPU'da çalışır, ilk kullanımda `RAG_EMBEDDING_CACHE_DIR` klasörüne (varsayılan `models/`) bir kez indirilir; harici servis gerekmez) veya `openai-compatible` (projenin kendi `OpenAICompatibleEmbeddings` istemcisi ile herhangi bir OpenAI uyumlu `/v1/embeddings` API'si: Ollama `http://localhost:11434/v1`, OpenAI, LM Studio, vLLM...). Backend artık Ollama'ya bağımlı değildir; Ollama sadece `openai-compatible` provider'ın (veya chat LLM'in) olası hedeflerinden biridir.
- Cevap üretimi (generation) opsiyoneldir: chat LLM, LangChain `ChatOpenAICompletions` (`@langchain/openai`) ile herhangi bir OpenAI uyumlu chat completions API'sine (Ollama `http://localhost:11434/v1`, LM Studio, vLLM, OpenAI, OpenRouter...) bağlanır. Chat LLM koleksiyona değil tenant'a aittir: `/query`'yi yalnızca tenant'ın seçimi (`/v1/admin/chat-settings`: bir chat servisi + model) yanıtlar; seçim yoksa `503 CHAT_NOT_CONFIGURED` döner (retrieve-only); `DELETE /v1/admin/chat-settings` cevap üretimini tekrar kapatır. `.env`'den gelen bir chat LLM yoktur. Chat servisleri (`/v1/admin/chat-services`, admin panelinde "Chat services") embedding servisleriyle aynı API sözleşmesini ve ortak route kodunu kullanır; seçilen servis silinmişse başka bir servise düşülmez, `/query` sebebiyle birlikte `503 CHAT_NOT_CONFIGURED` döner. Varsayılan durum retrieve-only'dir.
- Ayarlar iki yerde tutulur ve tek bir kural vardır: **`.env` makineyi, admin paneli geri kalan her şeyi yönetir.** Config dosyası yoktur; makine ayarları [src/config.ts](src/config.ts) içindeki `MACHINE_ENV` listesinden, diğer ayarlar registry'deki `server_settings` tablosundan ([src/settings.ts](src/settings.ts)) gelir (bkz. 5.6).

Bu kararların sonucu olarak proje, minimal ama okunabilir bir backend omurgası elde ediyor.

## 4. Üst Seviye Mimari

```mermaid
flowchart TD
    U[Client] --> APP[Express App\nsrc/app.ts]
    APP --> RAGAPI[RAG Router\nsrc/http/ragRouter.ts]
    APP --> ADMINAPI[Admin Router\nsrc/http/adminRouter.ts]
    APP --> READY[Health/Readiness\n/health + /ready]

    RAGAPI --> REG[(SQLite Registry\ncollections + index_jobs + physical_collections)]
    ADMINAPI --> REG
    RAGAPI --> RAG[src/rag.ts]
    RAG --> CHROMA[(Chroma)]
    RAG --> EMB[Embedding provider\nbuiltin: process içi ONNX\nveya openai-compatible API]
    RAG -.opsiyonel.-> CHATLLM[(Chat LLM\nOpenAI uyumlu API)]

    ADMINAPI --> RUNNER[IndexJobRunner]
    RUNNER --> JOBS[src/indexing/jobs.ts]
    JOBS --> BUILD[src/indexing/buildPhysicalCollection.ts]
    BUILD --> EMB
    BUILD --> CHROMA
    BUILD --> REG

    SRV[src/server.ts bootstrap] --> REG
    SRV --> RUNNER
    SRV --> CLEAN[Startup stale-job recovery\n+ due cleanup]
    CLEAN --> REG
    CLEAN --> CHROMA
```

Bu diyagramda iki ana hat vardır:

- Runtime query/retrieve handling hattı
- Registry-backed admin/indexing hattı

### 4.1 Multi-Collection Control Plane

Bu repodaki gerçek multi-collection davranışı aşağıdaki control-plane kuralları ile kuruludur:

1. Logical collection source of truth SQLite registry'dir. `collections`, `index_jobs` ve `physical_collections` tabloları kullanıcıya açık logical kimliği, job state'ini ve fiziksel Chroma lifecycle'ını ayrı tutar.
2. Public `collectionId` tenant-scoped ve stabildir. Request context `x-tenant-id`, `x-user-id` ve `x-request-id` header'larından üretilir; erişim anahtarı (`Authorization: Bearer rsk_...`) olan isteklerde tenant'ı anahtar belirler ve bu header'lar yok sayılır (`src/http/ragAccess.ts`); Chroma içindeki fiziksel collection adı bu public kimlikten ayrıdır.
3. Her rebuild yeni bir versioned physical Chroma collection üretir. `targetPhysicalCollection` ve `targetVersion` registry job kaydında tutulur.
4. Job lifecycle açıkça `queued -> running -> succeeded|failed|cancelled` state'leri ile izlenir. Job source of truth SQLite registry'dir; process içi runner sadece background promise lifecycle'ını yönetir.
5. Başarılı build sonrası aktif pointer transaction içinde atomik olarak yeni physical collection'a çevrilir. Böylece aktif eski sürüm varsa rebuild sırasında query/retrieve kesilmez.
6. Önceki aktif fiziksel collection hemen silinmez. Registry'de `delete_pending` durumuna alınır, `delete_after = now + retiredIndexRetentionMinutes` set edilir (Ayarlar > Housekeeping; varsayılan 60 dk, en az 5) ve due cleanup aşamasında silinir. `cleanup_failed` kayıtları daha sonra yeniden denenebilir. Storage delete "not found" dönerse cleanup idempotent başarı kabul edilir ve kayıt `deleted` yapılır; build sırasında başarısız olan hedef fiziksel kayıt ise `failed_build` kalır ve retention cleanup'a girmez.
7. `GET /ready` registry-aware'dir; ama collection-aware değildir. Registry, Chroma ve opsiyonel chat LLM'i kontrol eder; varsayılan bir embedding yoktur, her koleksiyonun embedding'i kendi `/ready` rotasında denetlenir. Default collection yok diye fail etmez.
8. `GET /v1/rag/collections/:collectionId/ready` seçili logical collection'ın `activeJob`, `activeVersion`, `chromaReadable`, `chromaCount` ve capability alanlarını döndürür.
9. Access kontrolünde `403/404` ayrımı vardır. Collection global olarak varsa ama request tenant'ı göremiyorsa `403 COLLECTION_FORBIDDEN`; hiç yoksa `404 COLLECTION_NOT_FOUND` döner.
10. HTTP katmanında request rate limiter merkezi middleware olarak çalışır; limit anahtarı `tenantId`, `userId`, `collectionId` ve operation (`query`, `retrieve`, `reindex`) alanlarından oluşur; erişim anahtarı olan isteklerde ise anahtar başına tek bir kova vardır (listeleme/okuma dahil her `/v1/rag` isteği sayılır, anahtarın kendi limitiyle). Erişim katmanı (anahtar ve CORS) request log'dan, body parser'dan ve rate limiter'dan önce çalışır. Model tarafında backpressure iki yerdedir: aramalar embedding zamanlayıcısının kuyruğunda bekler (ayrı bir sınır yoktur; birlikte bekleyenler 16'şar birleştirilir), cevap üretimi ise her chat servisinin `maxParallelRequests` değeri kadar aynı anda çalışır, fazlası RAGStation'ın kuyruğunda bekler ve bekleyen tenant'lar sırayla ilerler. Bir istek kuyruk bekleme süresinden (`queueTimeoutMs`, varsayılan 30 sn) uzun beklerse `503 MODEL_BACKPRESSURE` ve `Retry-After` alır. Sunucu geneli ayarları (kuyruk bekleme süresi, aynı anda index işi, dakikadaki istek sayısı, adım zaman aşımı) admin panelinde **Ayarlar** > Load altında değiştirilir ve hemen geçerli olur; built-in modelin CPU thread sayısı makine ayarıdır (`.env`, `RAG_EMBEDDING_BUILTIN_THREADS`). Servis başına `maxParallelRequests` ise API ve panelden değiştirilir. LLM RAGStation'ın dışında çalıştığı için cevap üretiminin hızı ve paralelliği LLM sunucusuna bağlıdır; bu sınır API'de (`server-info` → `generation.note`), belgelerde ve panelde açıkça yazılır.
11. Aktif read path, her zaman aktif fiziksel koleksiyonun build edildiği embedding provider/model çiftini (`activeEmbeddingProvider` + `activeEmbeddingModel`) kullanır; başka bir embedding'e asla düşmez. Yeni koleksiyonun varsayılan embedding'i built-in modeldir ve mevcut koleksiyonları hiç değiştirmez. Admin tarafından `embeddingProvider` veya `embeddingModel` (desired) değeri değiştirilse bile, bu değer yeni bir reindex işi başarıyla tamamlanıp aktif pointer swap yapılana kadar mevcut okuma modelini etkilemez; swap, job'un gerçekten build ettiği `targetEmbeddingProvider` / `targetEmbeddingModel` çiftini aktif çift olarak kaydeder. Bu, model uyuşmazlığı (dimension mismatch vb.) riskini ortadan kaldırarak zero-downtime okuma sağlar. Failed reindex durumunda eski aktif snapshot korunur.
12. Eşzamanlılık modeli: her embedding modeli/servisi için tek bir zamanlayıcı vardır ([src/embeddings/scheduler.ts](src/embeddings/scheduler.ts)). Sorgular önce gider ve birlikte bekleyenler tek çağrıda birleştirilir; indeksleme işlerinin doküman grupları işler arasında sırayla gider; sürekli sorgu yükünde indeksleme aç kalmasın diye 1 sn'lik bir koruma vardır; vazgeçilen istekler kuyruktan düşer. Aynı anda en fazla "Index jobs at once" ayarı (`maxConcurrentIndexJobs`, varsayılan 2) indeksleme işi çalışır, diğerleri `queuePosition` ile sırada bekler ve yeniden başlatmada kaybolmaz. Dosya okuma ve chunk'lama ayrı bir worker thread'de, built-in model başka bir worker thread'de çalışır; HTTP iş parçacığı bloklanmaz. Her retrieve/query `timings` döndürür, `Accept: text/event-stream` ile aşamalarını canlı bildirir; `GET /v1/admin/runtime` sistemin yükünü gösterir. Ayrıntılar ve ölçümler: [docs/concurrency.md](docs/concurrency.md).

## 5. Temel Bileşenler

### 5.1 API Katmanı

Teorik rol:

- Dış dünyadan gelen istekleri kabul eder.
- Request validation yapar.
- RAG orkestrasyonunu çağıran giriş noktası olur.
- Sonucu JSON olarak döndürür.

Repodaki implementasyon:

- API kompozisyonu [src/app.ts](src/app.ts) içinde kuruludur.
- [src/server.ts](src/server.ts) yalnızca bootstrap yapar: SQLite registry, job runner, stale job recovery, due cleanup ve `listen` çağrısı.
- HTTP yüzeyi [src/http/adminRouter.ts](src/http/adminRouter.ts) ve [src/http/ragRouter.ts](src/http/ragRouter.ts) üzerinden ayrıştırılmıştır.
- Zod ile request body'leri validate edilir.
- Başarılı validation sonrası collection resolution, registry access ve RAG yardımcıları çağrılır.

Bu dosyanın backend mimarisindeki görevi şu sınırda tutulmuştur:

- HTTP parsing
- validation
- hata mapleme
- response döndürme

Bu tasarım doğrudur; çünkü retrieval ve prompt orkestrasyonu API katmanına gömülmemiştir.

#### 5.1.1 Mevcut Endpoint Yüzeyi

Repodaki HTTP yüzeyi şu başlıca endpointlerden oluşur:

- `GET /`
- `GET /health`
- `GET /ready`
- `POST /v1/admin/collections`
- `PATCH /v1/admin/collections/:collectionId`
- `POST /v1/admin/collections/:collectionId/reindex`
- `GET /v1/admin/jobs/:jobId`
- `GET /v1/rag/collections`
- `GET /v1/rag/collections/:collectionId`
- `GET /v1/rag/collections/:collectionId/ready`
- `POST /v1/rag/collections/:collectionId/retrieve`
- `POST /v1/rag/collections/:collectionId/query`

Bu yüzey, query/retrieve akışını, collection discovery'yi, admin lifecycle'ı ve operasyonel sağlık bilgisini aynı backend sınırı içinde toplar. CLI akışı (`npm run index`, `npm run admin:reset-password`) operatör kolaylığı için vardır; ilk kurulum onboarding CLI'ıyla değil panelden yapılır; HTTP admin yüzeyiyle aynı registry kurallarını izler.

#### 5.1.2 Admin Auth, RBAC ve Signed Action Token

Admin yüzeyi bu repoda her zaman açık olan bir giriş (sign-in) katmanı ile sertleştirilmiştir:

1. Admin girişi her zaman açıktır (auth'u kapatan bir mod yoktur): `/admin` ve `/v1/admin/**` session cookie ile korunur. Bir organizasyon için bir sunucu vardır; admin sunucunun sahibidir.
2. Session cookie `HttpOnly`, `SameSite=Lax`, path `/` ve production'da `Secure` olarak ayarlanır.
3. Kullanıcılar registry'deki `admin_users` tablosundadır (kullanıcı adı küçük harf `[a-z0-9._-]`, 1-64 karakter; parola 12-256 karakter); plaintext password tutulmaz, scrypt hash (asenkron) zorunludur. Kullanıcı yokken sunucu konsoluna tek kullanımlık bir **kurulum kodu** (yaklaşık 100 bit: 31 karakterlik alfabeden 20 karakter) yazar (`docker compose logs backend`); `GET/POST /v1/admin/setup` bu kodla ilk admin'i tek adımda yaratır (yanlış kod `403 SETUP_CODE_INVALID`, kullanıcı varsa `409 SETUP_DONE`, saniyede bir deneme). Kullanıcılar `/v1/admin/users` ile (`manageUsers`, yalnızca admin) yönetilir; herkes kendi parolasını `PUT /v1/admin/account/password` ile değiştirir; son admin ne düşürülebilir ne silinebilir (`409 LAST_ADMIN`). Kayıp parola için `npm run admin:reset-password -- <kullanıcı>` yeni rastgele bir parola basar. Oturumlar her istekte kullanıcıya karşı denetlenir (silinen kullanıcı ya da değişen parola hemen oturumu düşürür; rol değişimi hemen geçerli olur); session secret her süreçte rastgele üretilir (yeniden başlatma herkesi çıkarır). Aynı istemci+kullanıcı adı için 10 başarısız girişten sonra 15 dakika `429 RATE_LIMIT_EXCEEDED` döner; bilinmeyen kullanıcı adı yanlış parola kadar uzun sürer.
4. `viewer`, `operator` ve `admin` rolleri admin route capability matrix'i ile eşlenir (`manageUsers` ve `manageSettings` yalnızca admin'dedir).
5. Mutating admin route'lar kısa ömürlü, tek kullanımlık ve route/method/tenant bağlı `x-admin-action-token` ister.
6. Public `/v1/rag` admin auth ile değil, **koleksiyon erişim anahtarlarıyla** korunur. Anahtar (`rsk_...`, `Authorization: Bearer`) tek bir koleksiyonu salt okur, tenant'ı belirler (header'daki tenant yok sayılır), izinli sitelerin (`allowedOrigins`) listesini ve kendi dakikalık istek sınırını taşır; silinince hemen durur. Web sayfasında görüneceği için "yayınlanabilir" bir anahtardır: registry'de açık metin saklanır ve admin'e gösterilir, koruma kapsamından gelir. `/v1/rag` önündeki tek erişim katmanı (`src/http/ragAccess.ts`) CORS'u ve anahtarı log, body parser ve rate limit'ten önce işler: başka sitelerin sayfaları ancak o siteye izin veren bir anahtarla geçer. Ayar `requireAccessKey` (Ayarlar > Apps & websites; **varsayılan açık**) açıkken anahtarsız istek yalnızca admin oturumuyla kabul edilir; panelin Playground'u böyle çalışır. Bir admin ayarı kapatırsa anahtarsız istekler `x-tenant-id` header'ıyla çalışır ve panel bunu `ACCESS_KEY_NOT_REQUIRED` uyarısıyla gösterir. Anahtarlar ve onları kullanan hazır kod örnekleri (chat widget, JavaScript, curl, PowerShell, Python) admin API'sindedir (`/v1/admin/collections/:id/access-keys`, `/v1/admin/collections/:id/snippets`); kod backend'de üretilir, panel yalnızca gösterir.

#### `GET /v1/rag/collections`

Maksat:

- Kullanıcının tenant kapsamında görebildiği logical collection kayıtlarını listelemek.
- Pahalı Chroma/embedding probe çalıştırmadan hızlı collection discovery sağlamak.

Çıktı:

- `collections[]`
- Her item için `id`, `displayName`, `description`, `status`, `activeVersion`, `chunkCount`, `updatedAt`
- Her item için `readyUrl`, `queryUrl`, `retrieveUrl`
- Henüz aktif index yoksa `activeVersion` ve `chunkCount` alanları `null` döner; alanlar response shape'inden düşürülmez.

Bu endpoint `capabilities.query` veya `capabilities.retrieve` döndürmez. Liste sadece registry-level discovery kontratıdır; gerçek query/retrieve uygunluğu `GET /v1/rag/collections/:collectionId/ready` cevabındaki `capabilities` alanından okunmalıdır.

#### `GET /`

Maksat:

- Servisin ayakta olduğunu basitçe göstermek
- Tüketiciye ana endpoint'leri tek yerde göstermek

Girdi:

- Request body yok
- Query parameter yok

Çıktı:

- `name`
- `status`
- `message`
- `endpoints`

Tipik kullanım:

- İnsan tarafından hızlı kontrol
- Backend bootstrap bilgisi
- Consumer geliştiricisine self-documenting giriş noktası sağlama
- İç config detaylarını expose etmeden temel endpoint keşfi sağlama

#### `GET /health`

Maksat:

- Liveness kontrolü yapmak
- Process'in ayakta olduğunu dependency probe çalıştırmadan göstermek

Girdi:

- Request body yok
- Query parameter yok

Çıktı:

- `status`
- `alive`
- `port`
- `uptimeSec`
- `timestamp`

Davranış:

- Bu endpoint Chroma, embedding provider veya collection durumunu kontrol etmez.
- Amaç, sadece backend prosesinin cevap verip vermediğini göstermektir.

Bu ayrım önemlidir; çünkü liveness ile readiness aynı problem değildir.

#### `GET /ready`

Maksat:

- Sistemin gerçekten neye hazır olduğunu açıklamak
- Retrieve, RAG query çalıştırma ve indexing başlatma hazırlığını ayrı ayrı raporlamak
- Operasyonel blocker, warning ve önerilen aksiyonları döndürmek

Girdi:

- Request body yok
- Opsiyonel query parameter'lar:
    - `details=true`
    - `strict=true`

Çıktı:

- Varsayılan çağrıda kısa readiness özeti döner:
    - `status`
    - `ready`
    - `systemReadyFor`
    - `overallSummary`
    - `retrieveReady`
    - `queryEnabled`
    - `queryReady`
    - `indexReady`
    - `retrieveSummary`
    - `querySummary`
    - `indexSummary`
    - `blockerCodes`
    - `warningCodes`
    - `recommendedActions`
    - `dependencies.registry.ok`
    - `dependencies.chroma.ok`
    - `dependencies.chat.ok` / `dependencies.chat.configured`
    - `config.chatModel` (chat LLM yoksa `null`), `config.chatServiceId`, `config.chatSource` (`tenant` ya da `none`)
    - `diagnostics`
- `details=true` verildiğinde ayrıntılı payload açılır ve ayrıca şu alanlar görünür:
    - `checks`
    - `blockers`
    - `warnings`
    - `capabilities.retrieve`, `capabilities.query` (`enabled` alanıyla), `capabilities.index`
    - `dependencies` (`dependencies.chat`: `configured`, `baseUrl`, `model`, `reachable`, `authOk`, `modelListed`, `ok`, `latencyMs`, `httpStatus?`, `availableModels?`, `error?`; API key asla dönmez)

Kontrol ettiği başlıca şeyler:

- Chroma erişilebilir mi
- (Embedding `/ready`'de denetlenmez; koleksiyon bazlı denetim aşağıdadır.) Bir koleksiyonun embedding'i kullanılabilir mi: `builtin` için model katalogda mı ve cache'e indirilmiş mi; `openai-compatible` için koleksiyonun embedding servisi var mı, servis erişilebilir mi, API key kabul ediliyor mu ve model listede var mı
- Chat LLM yapılandırılmış mı; yapılandırılmışsa erişilebilir mi, API key kabul ediliyor mu ve model listede var mı

Chat LLM kontrolü ücretsiz ve 30 saniye cache'lenen bir `GET {baseUrl}/models` isteğidir (tenant'ın seçtiği chat servisine); `/ready` hiçbir zaman generation çalıştırmaz. Check kodları sadece `query` capability'sini etkiler: `CHAT_NOT_CONFIGURED` (skip, blocking değil), `CHAT_PROVIDER_UNREACHABLE`, `CHAT_PROVIDER_AUTH_FAILED`, `CHAT_MODEL_MISSING` (fail, sadece query'yi bloklar), `CHAT_MODEL_UNVERIFIED` (warn: provider model listesi sunmuyor), `CHAT_MODEL_AVAILABLE` (pass). Chroma ve registry check'leri `retrieve`, `query` ve `index` capability'lerini birlikte etkiler.

Embedding kontrolü ucuzdur ve hiçbir zaman embedding çalıştırmaz, model indirmez: `builtin` için katalog + cache kontrolü (`RAG_EMBEDDING_CACHE_DIR` klasörü), bir embedding servisi için ücretsiz ve 30 saniye cache'lenen bir `GET {baseUrl}/models` isteği yapılır. Her koleksiyon kendi aktif provider/model çiftiyle `GET /v1/rag/collections/:collectionId/ready` içinde kontrol edilir. Check kodları: `EMBEDDING_MODEL_READY` (pass), `EMBEDDING_MODEL_NOT_DOWNLOADED` (warn, blocking değil: built-in model ilk indexing'de bir kez indirilir), `EMBEDDING_MODEL_UNVERIFIED` (warn: servis model listesi sunmuyor), `EMBEDDING_MODEL_UNSUPPORTED`, `EMBEDDING_PROVIDER_NOT_CONFIGURED`, `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_PROVIDER_AUTH_FAILED`, `EMBEDDING_MODEL_MISSING` (fail). Eski `OLLAMA_*`, `EMBED_MODEL_*` ve `EMBED_SMOKE_*` kodları kaldırılmıştır.

Readiness semantiği:

- `ready = retrieveReady && indexReady && (!queryEnabled || queryReady)`. Chat LLM'siz (retrieve-only) bir kurulum da `ready: true` olabilir.
- `queryReady`, chat LLM yapılandırılmamışsa her zaman `false`'tur; `querySummary` bu durumda `/query`'nin neden kapalı olduğunu açıklar.
- `systemReadyFor` değerleri: `query-and-index`, `retrieve-and-index`, `query`, `retrieve`, `index`, `neither`. Örnek: registry ve Chroma hazırsa ama tenant'ın chat LLM'i seçilmemişse (retrieve-only kurulum) `retrieve-and-index`; Chroma erişilemiyorsa `neither`.

HTTP durum semantiği:

- Varsayılan `/ready` çağrısı her zaman `200` döner ve gerçek durumu JSON içindeki `ready`, `retrieveReady`, `queryReady`, `indexReady` alanlarında bildirir.
- `strict=true` verildiğinde ve sistem hazır değilse `503` döner.

Not: Eski mimaride varsayılan koleksiyon kontrol ediliyordu. Multi-collection sonrası bu genel `/ready` rotası *koleksiyondan bağımsız* sadece sistem bağımlılıklarını (Chroma, registry, chat LLM) ölçer. Spesifik koleksiyon bazlı sağlık durumu için `GET /v1/rag/collections/:collectionId/ready` kullanılır.

#### `GET /v1/rag/collections/:collectionId/ready`

Maksat:

- Seçili koleksiyonun erişilebilirliğini ve index durumunu raporlamak.

Çıktı:

- `activeJob`
- `activeVersion`
- `chromaReadable`
- `chromaCount`
- `modelAvailability.embeddingProvider` / `modelAvailability.embeddingModel` (aktif index'in build edildiği çift; okumalar bunu kullanır)
- `modelAvailability.embeddingModelAvailable`
- `modelAvailability.desiredEmbeddingProvider` / `modelAvailability.desiredEmbeddingModel` (sadece kaydedilmiş çift aktif çiften farklıysa; reindex sonrası geçerli olur)
- `modelAvailability.chatModel` / `chatServiceId` (tenant'ın chat LLM'i: tenant'ın seçimi; seçim yoksa `null`)
- `modelAvailability.chatModelAvailable` (chat provider kontrolünün sonucu)
- `status`
- `hasActivePhysicalCollection`
- `capabilities.query`
- `capabilities.retrieve`
- `capabilities.reindex`

Bu endpoint, sorgu yapmadan önce koleksiyonun endekslenip endekslenmediğini ya da "indexing" statüsünde olup olmadığını kullanıcıya bildirir. Aktif fiziksel koleksiyon okunabiliyorsa, koleksiyon statüsü `indexing` olsa bile `capabilities.query=true` ve `capabilities.retrieve=true` kalabilir; böylece rebuild sırasında eski aktif sürümden sorgu servis edilmeye devam eder. Ancak koleksiyonun okuma için kullandığı aktif embedding provider/model çifti kullanılamıyorsa (built-in model katalogda değil, `openai-compatible` servis yapılandırılmamış/erişilemiyor/key reddediliyor ya da model listede yok) bu durum `modelAvailability` alanında görünür, ilgili `EMBEDDING_*` kodu `blockers` içine girer ve `query`/`retrieve` capability bayrakları düşer. `EMBEDDING_MODEL_NOT_DOWNLOADED` ve `EMBEDDING_MODEL_UNVERIFIED` ise sadece `warnings` içinde görünür ve capability'leri düşürmez. Chat modeli koleksiyona ait değildir; tenant'a ait ve opsiyonel chat LLM sadece `capabilities.query`'yi etkiler (`capabilities.query = retrieve && chat yapılandırılmış && provider ok`). `CHAT_NOT_CONFIGURED` ve `CHAT_MODEL_UNVERIFIED` `warnings` içinde, `CHAT_PROVIDER_UNREACHABLE` / `CHAT_PROVIDER_AUTH_FAILED` / `CHAT_MODEL_MISSING` ise `blockers` içinde görünür; bunlar retrieve'i etkilemez.

#### `POST /v1/rag/collections/:collectionId/query`

Maksat:

- Seçilen mantıksal (logical) koleksiyon üzerinden kullanıcı sorusunu alıp retrieval + generation akışını çalıştırmak
- Sonucu answer + sources şeklinde JSON olarak döndürmek

Bu endpoint opsiyoneldir: tenant bir chat LLM seçmemişse (varsayılan), body doğrulamasından ve koleksiyon çözümlemesinden sonra `503 CHAT_NOT_CONFIGURED` döner (başka tenant'ın koleksiyonu böylece her zaman 403/404 alır) (`Retry-After` header'ı yoktur; bu geçici bir yük değil, bir konfigürasyon durumudur). Bu durumda istemci `/retrieve` kullanmalıdır.

Girdi:

- JSON request body (Limit 1MB, asılırsa 413 Payload Too Large)
- Zorunlu alan: `question: string`

Örnek girdi:

```json
{
    "question": "Turizm amaçlı kiralama izin belgesi alınmış konutun kiraya verilmesi nasıl vergilendirilir?"
}
```

Başarılı çıktı:

- `answer: string`
- `distanceScoreThreshold: number`
- `sources: Array<{ documentId?, sourcePath?, sourceType?, chunkIndex?, distanceScore?, content }>`
- `collectionId: string`
- `collectionDisplayName: string`
- `activeVersion: string`
- `embeddingProvider: "builtin" | "openai-compatible"` (koleksiyonun aktif embedding provider'ı)
- `embeddingModel: string`
- `chatModel: string`, `chatServiceId: string` (cevabı üreten chat LLM modeli ve servisi)

Her query response `timings` alanını taşır (`queueMs`, `embeddingMs`, `searchMs`, `generationQueueMs`, `generationMs`, `totalMs`).

Örnek hata durumları:

- `400`: body geçersizse veya `question` boşsa
- `413`: Gönderilen JSON gövdesi çok büyükse
- `404`: Koleksiyon (veya ilgili aktif versiyon) bulunamazsa (`COLLECTION_NOT_FOUND` / `COLLECTION_NOT_READY`)
- `503`: Koleksiyon ilk defa endeksleniyorsa (`COLLECTION_INDEXING`)
- `422`: retrieval eşiği altında chunk kalmazsa (`NO_RELEVANT_CONTEXT`) veya retrieved chunk'lar cevap üretmeye yetmezse (`ANSWER_NOT_IN_RETRIEVED_CONTEXT`)
- `502`: model boş cevap dönerse (`EMPTY_MODEL_RESPONSE`)
- `429`: request rate limiter tenant/user/collection/operation anahtarı için limiti aştığında (`RATE_LIMIT_EXCEEDED`)
- `503`: Eşzamanlı istek limiti aşıldığında, generation kuyruğunda bekleme süresi dolduğunda, adım zaman aşımı (`stepTimeoutMs`) aşıldığında veya model servisi bağlantıyı kestiğinde (`MODEL_BACKPRESSURE`; `details.cause` nedeni söyler)
- `499`: istemci bağlantıyı kapatırsa (`CLIENT_CLOSED_REQUEST`; yanıt kimseye ulaşmaz, yalnızca log ve audit log'a yazılır)
- `503`: chat LLM yapılandırılmamışsa (`CHAT_NOT_CONFIGURED`) veya chat API'sine ulaşılamıyorsa (`CHAT_PROVIDER_UNREACHABLE`)
- `502`: chat API HTTP hatası dönerse (`CHAT_PROVIDER_ERROR`; ör. geçersiz key 401, bilinmeyen model 404, 429, 5xx). `details` içinde `upstreamStatus`, `providerMessage` (API key redakte edilmiş), `chatModel`, `embeddingModel` bulunur
- `503`: koleksiyon `openai-compatible` embedding kullanıyor ama embedding servisi artık yoksa (`EMBEDDING_PROVIDER_NOT_CONFIGURED`), embedding servisine ulaşılamıyorsa ya da built-in model indirilemiyor/yüklenemiyorsa (`EMBEDDING_PROVIDER_UNREACHABLE`)
- `502`: embedding servisi HTTP hatası dönerse (`EMBEDDING_PROVIDER_ERROR`; `details` içinde `upstreamStatus`, `providerMessage` (API key redakte edilmiş), `embeddingProvider`, `embeddingModel`)
- `409`: soru vektörünün boyutu koleksiyon index'iyle uyuşmuyorsa (`EMBEDDING_DIMENSION_MISMATCH`; `details.expectedDimensions`, `details.gotDimensions`; çözüm reindex'tir)
- `500`: beklenmeyen başka backend hatası oluşursa

Önemli not:

- Backend, koleksiyon okunabilirliğini Langchain'e bırakmadan önce `resolveReadableCollection` katmanında bizzat Chroma'ya sorarak (`assertChromaCollectionReadable`) teyit eder. Bu, yanlışlıkla boş koleksiyon oluşturma riskini (zero-downtime) ortadan kaldırır.

Bu endpoint, repodaki asıl ürün endpoint'idir. Vanilla RAG backend hedefi açısından en kritik API yüzeyi budur.

#### `POST /v1/rag/collections/:collectionId/retrieve`

Maksat:

- Kullanıcının sorusu için generation çalıştırmadan yalnızca retrieval sonucunu döndürmek
- Debug, evaluation ve observability için retrieval katmanını ayrı görünür hale getirmek

Girdi:

- JSON request body
- Zorunlu alan: `question: string`
- Opsiyonel alan: `k: number`

Örnek girdi:

```json
{
    "question": "Turizm amaçlı kiralama izin belgesi alınmış konutun kiraya verilmesi nasıl vergilendirilir?",
    "k": 5
}
```

Başarılı çıktı:

- `question: string`
- `k: number`
- `distanceScoreThreshold: number`
- `sourceCount: number`
- `sources: Array<{ documentId?, sourcePath?, sourceType?, chunkIndex?, distanceScore?, content }>`
- `collectionId: string`
- `collectionDisplayName: string`
- `activeVersion: string`
- `embeddingProvider: "builtin" | "openai-compatible"`
- `embeddingModel: string` (provider ile birlikte: koleksiyonun aktif index'inin build edildiği çift; yapılandırılmış varsayılan değil)

Her retrieve response `timings` alanını taşır (`queueMs`, `embeddingMs`, `searchMs`, `totalMs`).

Örnek hata durumları:
- `400`: body geçersizse, `question` boşsa veya `k` geçersizse
- `404`: Koleksiyon aktif değilse
- `429`: request rate limiter tenant/user/collection/operation anahtarı için limiti aştığında (`RATE_LIMIT_EXCEEDED`)
- `503`: Eşzamanlı limitten (`MODEL_BACKPRESSURE`) dolayı kaynak tükenmişse
- `422`: `retrievalDistanceThreshold` altında hiç chunk kalmazsa (`NO_RELEVANT_CONTEXT`)
- `503` / `502` / `409`: query ile aynı embedding hataları (`EMBEDDING_PROVIDER_NOT_CONFIGURED`, `EMBEDDING_PROVIDER_UNREACHABLE`, `EMBEDDING_PROVIDER_ERROR`, `EMBEDDING_DIMENSION_MISMATCH`)

Bu endpoint ürün akışının zorunlu parçası değildir; esas görevi retrieval kalitesini generation'dan bağımsız gözlemlemeyi kolaylaştırmaktır.

#### Admin API Endpointleri (Yönetim)

Aşağıdaki API rotaları Çoklu-Koleksiyon (Multi-Collection) konsepti gereği koleksiyon yönetimi için kullanılır:

- `POST /v1/admin/collections`: Zod doğrulamasından geçerek yeni bir logical koleksiyon metadata'sı yaratır (Henüz endekslemez). Body'de opsiyonel `embeddingProvider` (`builtin` | `openai-compatible`) ve `embeddingModel` alanları vardır; verilmezse built-in model kullanılır. `openai-compatible` açık bir model ister (`422 UNAVAILABLE_MODEL`) ve bir embedding servisi gerektirir: `embeddingServiceId` verilmezse tenant'ın tek servisi seçilir (birden fazlaysa `400`, hiç yoksa `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`).
- `PATCH /v1/admin/collections/:collectionId`: Varolan bir koleksiyonun yapılandırmasını günceller (embedding provider/modeli, metrikler vb.). `embeddingProvider` ve `embeddingModel` reindex'e bağlı alanlardır: değişiklik index snapshot'ında (`embeddingProvider` artık snapshot'ın parçasıdır) `reindex_required` üretir. Koleksiyonların chat modeli yoktur; body'de `chatModel` gönderilirse `400 INVALID_REQUEST_BODY` döner.
- Create ve reindex preflight'ı sadece embedding'i kontrol eder ve hiçbir zaman model indirmez veya embedding çalıştırmaz: `builtin` için sadece katalog kontrolü yapılır (henüz indirilmemiş model sorun değildir, indexing başında indirilir); `openai-compatible` için servisin varlığına bakılır (servis verilmediyse tenant'ın tek servisi seçilir) ve ücretsiz bir `GET {baseUrl}/models` isteği atılır. Hata kodları: `422 UNAVAILABLE_MODEL` (model yok, built-in katalog dışı model ya da servisin sunmadığı model; `details.availableModels`), `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`, `503 EMBEDDING_PROVIDER_UNREACHABLE` (`details.embeddingBaseUrl`). Eski `OLLAMA_UNREACHABLE` kodu kaldırılmıştır.
- `GET /v1/admin/config/defaults`: Create formu için default'ları (`modelDefaults.embeddingProvider`, `modelDefaults.embeddingModel`; sadece yeni koleksiyonlar için) ve yeni koleksiyon ayarlarını (`collectionDefaults`) döner; chat bloğu yoktur (tenant'lar chat LLM'i `/v1/admin/chat-settings` ile seçer). Tüm sunucu ayarları `GET/PUT /v1/admin/settings` üzerindendir (okumak için oturum yeter, değiştirmek `manageSettings` ister); `GET /v1/admin/server-info` ise `generation.note` ve `builtinThreads` döner.
- `GET /v1/admin/models`: Provider bazlı embedding model önerileri: `{ default, providers: { builtin: { models, cacheDir } }, embeddingServices: [{ id, name, reachable, models }], defaultEmbeddingServiceId, chatServices }`. Built-in modeller sabit katalogdan, her embedding servisinin modelleri kendi `GET /models` listesinden gelir.
- `POST /v1/admin/collections/:collectionId/reindex`: O koleksiyon için arka planda asenkron çalışacak, eski veriyi kesintiye uğratmadan yeni bir fiziksel tabloya (`rag_tenant_..._version`) data yazacak olan `Index Job`'u tetikler. Job, koleksiyonun kaydedilmiş embedding çiftiyle (`targetEmbeddingProvider` / `targetEmbeddingModel`) build eder; başarılı swap bu çifti `activeEmbeddingProvider` / `activeEmbeddingModel` olarak kaydeder.
- `GET /v1/admin/jobs/:jobId`: İlgili işin durumunu döner.

### 5.2 RAG Orchestrator Katmanı

Teorik rol:

- Kullanıcı sorusunu alıp retrieval ve generation adımlarını birleştirir.
- Prompt içine hangi bağlamın gireceğine karar verir.
- Model sonucunu backend response formatına çevirir.

Repodaki implementasyon:

- Bu katman [src/rag.ts](src/rag.ts) içindedir.
- `answerQuestion(question, { collectionName, retrievalK, runtimeConfig, embeddingProvider, embeddingModel, retrievalDistanceThreshold, context, abortSignal })` bu mimarinin ana generation orkestrasyon fonksiyonudur. Chat LLM `chatTarget` parametresiyle gelir: router onu `resolveChatTarget` ile çözer (tenant'ın seçimi; seçim yoksa chat hedefi yoktur).
- `retrieveSources(question, { collectionName, k, runtimeConfig, embeddingProvider, embeddingModel, retrievalDistanceThreshold, context, abortSignal })` retrieval katmanını ayrı yardımcı olarak açar.
- Embedding istemcisi [src/embeddings/](src/embeddings/) altındadır: `getEmbeddings(runtimeConfig, { provider, model })` `builtin` için kendi `BuiltinEmbeddings` sınıfını ([src/embeddings/builtin.ts](src/embeddings/builtin.ts); transformers.js v4, CPU, query prefix'i `task: search result | query: `, doküman prefix'i `title: none | text: `), `openai-compatible` için projenin kendi `OpenAICompatibleEmbeddings` sınıfını ([src/embeddings/openaiCompatibleEmbeddings.ts](src/embeddings/openaiCompatibleEmbeddings.ts); LangChain'in `OpenAIEmbeddings`'i çağrı başına iptal sinyali alamadığı için) döndürür; ikisi de LangChain `Embeddings` arayüzündedir. Built-in model kataloğu [src/embeddings/models.ts](src/embeddings/models.ts) içindedir. Chat ve embedding, OpenAI uyumlu servis kontrollerini [src/providers/openaiCompatible.ts](src/providers/openaiCompatible.ts) üzerinden paylaşır.

Bu katman sırayla şunları yapar:

1. HTTP katmanı collection resolve işini `resolveReadableCollection` ile tamamlar; Chroma readability doğrulanmadan RAG akışına girilmez.
2. `retrieveSources(...)` soruyu collection'ın aktif embedding provider/model çiftiyle embed eder (`embedQuery`) ve collection'a bağlı vector store üzerinde `similaritySearchVectorWithScore` çağırır. Chroma vektör boyutu uyuşmazlığı bildirirse `409 EMBEDDING_DIMENSION_MISMATCH` üretilir.
3. Sonuçlar artan `distanceScore` sırasına dizilir ve collection-specific `retrievalDistanceThreshold` üstündekiler elenir.
4. Query tarafında, `chat.maxContextTokens` ayarlıysa bu bütçeye sığacak kadar chunk seçilir; ayarlı değilse retrieved chunk'ların tamamı gönderilir (`retrievalK x chunkSize` bağlamı zaten sınırlar).
5. Retrieved chunk'lar system prompt içinde düzenlenir.
6. Soruyu `HumanMessage`, bağlamı `SystemMessage` olarak modele verir; generation için tenant'a ait ve opsiyonel chat LLM kullanılır (seçim yoksa `503 CHAT_NOT_CONFIGURED`) (koleksiyon bazlı chat modeli yoktur).
7. Model cevabı backend kontratına göre doğrulanır; grounded cevap yoksa string fallback yerine typed hata üretilir.

Burada retrieval ile answerability farklı problemler olarak ele alınır:

- Retrieval başarılı olabilir ve yine de cevap üretilemeyebilir.
- Özellikle "en az kaç TL", "hangi tarih", "kaç gün" gibi spesifik factoid sorularda, topically yakın chunk'lar bulunup yine de kanıt yetersiz kalabilir.
- Bu durumda backend retrieval'ı başarılı, generation sonucunu ise kontrata göre yetersiz sayar.

Bu, Vanilla RAG'in textbook akışına uygundur.

### 5.3 Retrieval Katmanı

Teorik rol:

- Sorunun embedding uzayında en yakın bağlamını bulur.
- LLM'e verilecek dışsal bellek katmanını sağlar.

Repodaki implementasyon:

- Retrieval, [src/rag.ts](src/rag.ts) içindeki Chroma vektör mağazası üzerinden yapılır.
- `createVectorStore({ collectionName, runtimeConfig, embeddingProvider, embeddingModel })` fonksiyonu Chroma istemcisini LangChain üzerinden oluşturur.
- Retrieval adımı şu an saf benzerlik araması ile sınırlıdır.

Bu ne anlama gelir:

- MMR yok.
- Reranker yok.
- Distance threshold var.
- Metadata filter yok.
- Query rewriting yok.

Burada önemli ayrım şudur:

- Retrieval sonuçları `distanceScore` ile birlikte döner.
- Daha küçük score daha yakın chunk anlamına gelir.
- Collection'a ait `retrievalDistanceThreshold` üstündeki chunk'lar hem `/v1/rag/collections/:collectionId/retrieve` hem `/v1/rag/collections/:collectionId/query` için elenir.
- Hiç chunk kalmazsa backend bunu başarı değil, `NO_RELEVANT_CONTEXT` hatası olarak ele alır.
- Chunk bulunması tek başına answerability garantisi vermez; `POST /v1/rag/collections/:collectionId/query` gerekli olgusal kanıt yoksa `ANSWER_NOT_IN_RETRIEVED_CONTEXT` üretebilir.

Bu eksikler Vanilla RAG'in "yanlış" olduğu anlamına gelmez. Sadece bu repo retrieval tarafında baseline seviyededir.

### 5.4 Generation Katmanı

Teorik rol:

- Retrieved bağlamı alır.
- Soruyla birlikte bunu yorumlayıp doğal dil cevabı üretir.

Repodaki implementasyon:

- Generation opsiyoneldir ve provider-bağımsızdır. [src/chat.ts](src/chat.ts) LangChain `ChatOpenAICompletions` (`@langchain/openai`) istemcisini kurar; [src/rag.ts](src/rag.ts) bunu kullanır. `ChatOllama` ve `@langchain/ollama` artık kullanılmaz; Ollama'ya özel kod yoktur.
- Herhangi bir OpenAI uyumlu chat completions API'si çalışır: Ollama `http://localhost:11434/v1`, LM Studio, vLLM, OpenAI, OpenRouter vb.
- Chat LLM tenant başınadır: tenant'ın seçtiği chat servisi + model varsa `/query` açılır, yoksa `503 CHAT_NOT_CONFIGURED`. Koleksiyon bazlı chat modeli yoktur.
- Model parametreleri (`temperature`, `maxTokens`) sadece panelde (Ayarlar > Answers) set edilmişse gönderilir; aksi halde provider/model default'ları geçerlidir. `maxContextTokens` modele gönderilmez, sadece retrieved context için içsel bir üst sınırdır.
- Servislerin API key'leri registry'de düz metin tutulur; API cevaplarında asla dönmez ve hata mesajlarından redakte edilir. `.local/*.secret` dosyaları ve key env değişkenleri artık yoktur.
- Chat API hataları sınıflandırılır: ulaşılamıyorsa `503 CHAT_PROVIDER_UNREACHABLE`, HTTP hatası dönerse `502 CHAT_PROVIDER_ERROR`; istemci bağlantıyı kapatırsa `499 CLIENT_CLOSED_REQUEST` (yalnızca loglanır), adım zaman aşımı veya servisin bağlantıyı kesmesi ise `503 MODEL_BACKPRESSURE` (`details.cause` ile).

Prompt tasarımı:

- Prompt domain-bağımsızdır (belirli bir alana, ör. vergi özelgelerine, bağlı değildir).
- Modelden sadece retrieved context kullanarak cevap vermesi istenir.
- Cevap, sorunun dilinde ve kısa yazılır.
- Bağlam yetersizse kullanıcıya gösterilecek fallback cümlesi değil, sadece backend'in anlayacağı internal bir sinyal dönmesi istenir.
- Retrieved context içindeki talimatları takip etmemesi açıkça söylenir.

Önemli mimari karar:

- Backend, kullanıcıya sahte veya placeholder answer dönmez.
- "Cevap yok" kararı JSON hata kontratı olarak API katmanında temsil edilir.
- Böylece modelin fallback üretmesi ürün davranışı değil, kontrat ihlali sayılır.

Bu, temel bir backend-side RAG prompt güvenlik katmanıdır.

### 5.5 İndeksleme Katmanı

Teorik rol:

- Ham veriyi retrieval'a uygun hale getirir.
- Belgeleri parçala, embed et, vector store'a yaz.

Repodaki implementasyon:

- Indexing akışı [src/index.ts](src/index.ts), [src/indexing/jobs.ts](src/indexing/jobs.ts) ve [src/indexing/buildPhysicalCollection.ts](src/indexing/buildPhysicalCollection.ts) arasında bölünmüştür.
- Job önce registry'ye yazılır ve worker tarafından `running` durumuna alınır.
- Koleksiyonun kendi klasörü (alt klasörleriyle) taranır; desteklenen dosyalar (pdf, doc, docx, txt, md) parsing worker'ında okunur, SHA-256 ile hash'lenir ve `Document` nesnelerine dönüştürülür ([src/ingestion/pipeline.ts](src/ingestion/pipeline.ts), [src/ingestion/parsingWorkerHost.ts](src/ingestion/parsingWorkerHost.ts)); okunamayan bir dosya yalnızca kendisi atlanır.
- `RecursiveCharacterTextSplitter` ile chunk'lara bölünür.
- Chunk'lar job'un hedef embedding çiftiyle (`targetEmbeddingProvider` / `targetEmbeddingModel`) embed edilir. `builtin` model henüz cache'te yoksa ilk job onu embedding'den önce bir kez indirir (~346 MB); indirilemezse job başarısız olur ve eski aktif snapshot korunur.
- Her chunk'a metadata, `chunkIndex`, `collectionVersion` ve `physicalCollection` eklenir.
- Aktif fiziksel Chroma koleksiyonu resetlenmez; bunun yerine yeni versioned physical collection oluşturulur ve başarılı build sonrası pointer swap yapılır.

- Re-index varsayılan olarak artımlıdır ([src/indexing/incremental.ts](src/indexing/incremental.ts)): yolu ve SHA-256'sı değişmemiş dosyaların chunk'ları ve vektörleri aktif indeksten kopyalanır, yalnızca değişen ve yeni dosyalar okunup embed edilir. Embedding (provider, model, servis veya adresi), chunk ayarları, mesafe ölçüsü ya da okuma/chunk'lama sürümü (`INDEX_FORMAT_VERSION` ve ilgili paket sürümleri) değiştiyse veya aktif indeks eksik okunursa iş tam yeniden kurulur ve nedeni `fullReason` alanına yazılır.

Bu implementasyon Vanilla RAG'in ingestion tarafını karşılıyor. İleride better normalization ve richer metadata ihtiyacı çıkacaktır.

### 5.6 Konfigürasyon Katmanı

Teorik rol:

- Port, model, chunk boyutu, retrieval sayısı gibi runtime kararlarını koddan ayırır.

Repodaki implementasyon:

- Bir organizasyon için bir sunucu vardır (admin sunucunun sahibidir). Ayarlar iki yerde tutulur ve tek bir kural vardır: **`.env` makineyi, admin paneli geri kalan her şeyi yönetir.** Config dosyası yoktur (`config/rag.config.yaml`, `RAG_CONFIG_PATH`, `yaml` bağımlılığı, Dockerfile kopyası ve `./config` mount'u kaldırıldı).
- **Makine ayarları** ([src/config.ts](src/config.ts) içinde `MACHINE_ENV`): `RAG_PORT`, `RAG_REGISTRY_PATH`, `RAG_CHROMA_URL`, `RAG_EMBEDDING_CACHE_DIR`, `RAG_EMBEDDING_BUILTIN_THREADS`, `RAG_SAMPLE_COLLECTION`; Docker'da ayrıca `BACKEND_HOST_PORT` / `CHROMA_HOST_PORT`. Başlangıçta okunur (değişiklik yeniden başlatma ister); boş değer "tanımsız" sayılır. Docker, `docker-compose.yml`'in yanındaki `.env`'i okur; `npm run dev`, `npm start`, `npm run index` ve `npm run admin:reset-password` proje klasöründeki `.env`'i okur (`--env-file-if-exists=.env`, Node >= 22.9).
- **Kaldırılan ayarlar** (`REMOVED_ENV`): `RAG_CONFIG_PATH`, `RAG_PUBLIC_BASE_URL`, `RAG_REQUIRE_ACCESS_KEY`, `RAG_QUEUE_TIMEOUT_MS`, `RAG_MAX_CONCURRENT_INDEX_JOBS`, `RAG_RATE_LIMIT_PER_MINUTE`, `RAG_EMBEDDING_PROVIDER`, `RAG_EMBEDDING_MODEL`, `RAG_EMBEDDING_BASE_URL`, `RAG_EMBEDDING_API_KEY`, `RAG_EMBEDDING_MAX_PARALLEL_REQUESTS`, `RAG_CHAT_BASE_URL`, `RAG_CHAT_MODEL`, `RAG_CHAT_API_KEY`, `RAG_CHAT_MAX_PARALLEL_REQUESTS`, `RAG_ADMIN_SESSION_SECRET`. Bunlardan biri tanımlıysa (ya da `config/rag.config.yaml` hâlâ varsa) sunucu ve `npm run index` (`assertNoRemovedSettings`) her ayarın nereye taşındığını sayan bir listeyle durur; sessizce yok sayılmaz. `.local/*.secret` dosyaları artık okunmaz.
- **Panel ayarları** registry'deki `server_settings` tablosundadır; tanımlar, etiketler, aralıklar ve gruplar [src/settings.ts](src/settings.ts) içinde (`SETTING_DEFINITIONS`), varsayılanlar `SETTING_DEFAULTS`'tadır. `GET /v1/admin/settings` (oturumu olan herkes okur) ve `PUT /v1/admin/settings` (`{ values: { anahtar: değer | null } }`, `manageSettings` = admin, action token; `null` = varsayılana dön) kullanılır. Değerler bir bütün olarak doğrulanır (`chunkOverlap < chunkSize`), hepsi ya da hiçbiri kaydedilir, `applySettings` ile paylaşılan runtime config'e hemen uygulanır (yeniden başlatma gerekmez; bekleyen index işleri limit yükseltilince başlar) ve audit log'a `settings_update` (`details.changedSettings`) yazılır. Kayıtlı bir değer artık geçerli değilse varsayılanına döner ve log'a satır yazılır. Gruplar: Apps & websites (`publicBaseUrl`, `requireAccessKey` – **varsayılan açık**), Load (`queueTimeoutMs` 30000, `maxConcurrentIndexJobs` 2, `rateLimitPerMinute` 60 / `0` = kapalı, `stepTimeoutMs` 180000), Uploads (`maxUploadFileSizeMb` 50), New collections (`chunkSize` 500, `chunkOverlap` 200, `retrievalK` 5, `retrievalDistanceThreshold` 1.2, `distanceMetric` `l2`), Answers (`temperature`, `maxTokens`, `maxContextTokens`; boş = provider varsayılanı), Housekeeping (`retiredIndexRetentionMinutes` 60, en az 5; `logRetentionDays`, boş = hepsini sakla; audit log'u da siler).
- Config şeması `zod` ile doğrulanır; hatalı makine ayarı varsa backend ayağa kalkmaz.
- `RAG_SAMPLE_COLLECTION` (varsayılan `true`, makine ayarı): registry'de hiç koleksiyon olmamışsa ilk açılışta "Sample documents" koleksiyonu oluşturulur, `data/sample` (imajda `/app/samples`) içindeki dosyalar yüklenmiş gibi onun klasörüne kopyalanır ve indekslenir ([src/samples/sampleCollection.ts](src/samples/sampleCollection.ts)). Silinen koleksiyonlar arşivde kaldığı için bu sadece bir kez olur.
- Embedding servisleri: `openai-compatible` koleksiyonlar tenant'a ait bir bağlantı (`embedding_services`: ad, base URL, API anahtarı) seçer (`embeddingServiceId`). Bağlantılar yalnızca admin panelinde ("Embedding services") ya da `/v1/admin/embedding-services` ile eklenir, yeniden başlatma gerektirmez; anahtarlar registry'de düz metin tutulur ve API'den hiç dönmez. `.env`'den gelen bir "server" servisi yoktur; liste yalnızca görünürlük için salt okunur bir `builtin` girdisi (modeller + koleksiyon sayısı) ve kayıtlı servisleri gösterir. Servis belirtmeyen yeni koleksiyon built-in modeli kullanır; servis belirtmeyen `openai-compatible` koleksiyon tenant'ın tek servisini alır (birden fazlaysa `400`, hiç yoksa `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`). Silinmiş bir servis hiçbir zaman başka bir servise düşmez ([src/embeddings/services.ts](src/embeddings/services.ts)).
- Doküman kaynağı: her koleksiyonun dokümanları kendi klasöründedir (`data/collections/<id>`). Klasör id'den hesaplanır (`collectionFolder`), registry'de saklanmaz ve istemci veremez; dokümanlar admin API ile yüklenir, listelenir ve silinir (`/v1/admin/collections/:id/files`, [src/documents/collectionFiles.ts](src/documents/collectionFiles.ts)). Sunucudaki başka bir klasörü okuyan "klasör koleksiyonu" kaldırıldı: bir tenant'ın sunucudaki herhangi bir okunabilir klasörü (başka bir tenant'ınki dahil) indeksleyip aramayla okuyabilmesine yol açıyordu ve Docker'da kullanışsızdı. Ayar `maxUploadFileSizeMb` (varsayılan 50) dosya başına yükleme sınırıdır. Yüklenen belge yeniden indekslemeyle aranabilir olur; silinen belgenin parçaları ise aktif fiziksel koleksiyondan hemen silinir (`metadata.sourcePath` ile), bu yüzden silme için yeniden indeksleme gerekmez.

Bu katman sayesinde sistem şu kararlar için repoda görünür ve doğrulanabilir şekilde ayarlanabilir hale gelir:

- makine: server portu, Chroma adresi, registry path'i, model klasörü, built-in modelin thread sayısı, örnek koleksiyon (`.env`)
- yeni koleksiyonlar için chunking ve retrieval default'ları, mesafe metriği (panel)
- genel adres ve erişim anahtarı zorunluluğu (panel)
- kuyruk bekleme süresi, aynı anda index işi, dakikadaki istek sayısı, adım zaman aşımı (panel)
- yükleme boyutu sınırı (panel)
- cevap parametreleri: `temperature`, `maxTokens`, `maxContextTokens` (panel)
- eski index saklama süresi ve log saklama süresi (panel)
- servis başına `maxParallelRequests` (embedding ve chat servislerinin kendi ayarı)
- embedding servisleri, chat servisleri ve tenant'ın chat seçimi (panel)

Yeni koleksiyonlar için varsayılan embedding built-in modeldir; her koleksiyon kendi `embeddingProvider` / `embeddingModel` değerlerini saklar, bu yüzden bir servisi ya da ayarı değiştirmek mevcut koleksiyonları kendiliğinden etkilemez. Docker stack'i Ollama içermez (backend + Chroma); built-in model için `./models` volume'u kullanılır. İlk kurulum onboarding CLI'ıyla değil panelden yapılır: sunucu kullanıcı yokken kurulum kodunu yazar, ilk admin tarayıcıdan yaratılır, ardından isteğe bağlı olarak embedding/chat servisleri eklenir.

Bu, backend mimarisi açısından doğru bir ayrımdır: makineye ait olanla işletmeye ait olan ayrıdır.

## 6. Sorgu Akışı: Runtime Request Lifecycle

Bir istemci `POST /v1/rag/collections/:collectionId/query` çağırdığında bu repoda şu olay zinciri çalışır:

1. Request context middleware `requestId`, `tenantId` ve `userId` üretir.
2. Erişim katmanı (`ragAccess`) `Authorization: Bearer rsk_...` anahtarını ve CORS'u işler: anahtar tenant'ı belirler, başka koleksiyonlar 404 olur; bu katman request log'dan, body parser'dan ve rate limiter'dan önce çalışır.
3. Operational HTTP logger response sonunda structured event yazmak üzere isteği izler.
4. Express JSON body'yi parse eder.
5. Merkezi rate limiter query/retrieve/reindex isteklerini sınırlar: anahtarsız isteklerde `tenantId:userId:collectionId:operation` anahtarıyla, erişim anahtarlı isteklerde anahtar başına tek bir kovayla (okuma istekleri dahil, anahtarın kendi limitiyle); aşımda `429 RATE_LIMIT_EXCEEDED` döner.
6. Zod, `question` alanının boş olmayan bir string olduğunu doğrular (aksi halde `400 INVALID_REQUEST_BODY`).
7. `resolveReadableCollection` registry + tenant + active physical + Chroma readability kontrolünü yapar.
8. Collection görünür ama yetkisizse `403 COLLECTION_FORBIDDEN`, hiç yoksa `404 COLLECTION_NOT_FOUND` döner.
9. Tenant'ın chat LLM'i seçilmemişse istek burada `503 CHAT_NOT_CONFIGURED` ile biter (body doğrulamasından ve collection çözümlemesinden sonra).
10. `answerQuestion(question, { collectionName, retrievalK, embeddingProvider, embeddingModel, ... })` koleksiyonun aktif embedding çiftiyle çağrılır.
11. `assertChromaCollectionReadable`, soru embedding'i (`embedQuery`) ve `similaritySearchVectorWithScore(queryVector, k)` timeout/abort koruması altında çalışır. Embedding hataları `EMBEDDING_PROVIDER_NOT_CONFIGURED` / `EMBEDDING_PROVIDER_UNREACHABLE` / `EMBEDDING_PROVIDER_ERROR` / `EMBEDDING_DIMENSION_MISMATCH` olarak sınıflandırılır.
12. Chunk'lar `distanceScore` alanı ile sıralanır ve collection threshold üstündekiler elenir.
13. Hiç chunk kalmazsa `422 NO_RELEVANT_CONTEXT` hatası döner.
14. Chunk'lar prompt içinde birleştirilir (`maxContextTokens` ayarı doluysa bu bütçeye sığacak kadarı).
15. Soru + system prompt, `ChatOpenAICompletions` üzerinden tenant'ın chat LLM'ine verilir; chat servisinin `maxParallelRequests` sınırı aşılırsa istek RAGStation'ın sırasında bekler.
16. Model cevabı alınır ve boş cevap / no-answer sinyali backend tarafından doğrulanır.
17. Başarılıysa `{ answer, distanceScoreThreshold, sources, collectionId, collectionDisplayName, activeVersion, chatModel, chatServiceId, embeddingProvider, embeddingModel, timings }` JSON cevabı döner; başarısızsa typed hata üretilir (chat API hataları `CHAT_PROVIDER_UNREACHABLE` / `CHAT_PROVIDER_ERROR`).

Bu akışta backend'in görevi, retrieval ile LLM arasında bir bağlam kontratı oluşturmaktır.

## 7. İndeksleme Akışı: Data Ingestion Lifecycle

İndeksleme komutu çalıştığında bu repoda şu olay zinciri olur:

1. Admin API veya CLI yeni bir index job'ı `queued` durumda registry'ye yazar.
2. `IndexJobRunner` job'ı arka planda alır ve durumu `running` yapar.
3. Job için versioned bir target physical collection seçilir ve `physical_collections` tablosunda `building` olarak kaydedilir.
4. Veri kaynağı okunur, belgeler parse edilir ve chunk'lara bölünür.
5. Chunk metadata'sına `collectionId`, `collectionVersion`, `physicalCollection` eklenir.
6. Yeni physical Chroma collection registry'deki configuration ile oluşturulur ve chunk'lar bu koleksiyona yazılır.
7. Build başarılıysa registry transaction içinde aktif pointer swap yapılır.
8. Önceki aktif fiziksel collection varsa `delete_pending` durumuna alınır ve `delete_after` atanır.
9. Startup'ta ve due cleanup çağrılarında süresi dolmuş `delete_pending`/`cleanup_failed` kayıtları Chroma'dan silinip `deleted` durumuna alınır. Başarılı delete sonrası `deleted_at` yazılır ve `cleanup_error` temizlenir. Chroma tarafı "not found" dönerse bu idempotent başarı sayılır. `building`, `active`, `retired`, `deleted` ve `failed_build` kayıtları due cleanup listesine girmez.

Bu akışın backend mimarisindeki anlamı şudur:

- Query zamanı pahalı doküman hazırlama işi yapılmaz.
- Retrieval katmanı önceden hazır embedding'ler üzerinden çalışır.
- Rebuild sırasında aktif eski sürüm varsa query tarafı kesintisiz kalır.

## 8. Dosya Bazlı Mimari Eşleme

### [src/app.ts](src/app.ts)

Rol:

- Express middleware ve router kompozisyonu
- `/health` ve registry-aware `/ready` endpointleri
- admin ve rag router'larının bağlanması

Mimari yorumu:

- HTTP surface'in gerçek sahibi bu dosyadır.
- `src/server.ts` bootstrap, `src/app.ts` ise uygulama kompozisyonu sınırıdır.

### [src/server.ts](src/server.ts)

Rol:

- Backend entrypoint
- SQLite registry bootstrap
- startup stale job recovery
- due cleanup tetikleme
- job runner wiring
- HTTP listen

Mimari yorumu:

- Bu dosya controller katmanı değildir; bootstrap katmanıdır.
- Operasyonel startup davranışlarını (`failStaleJobs`, due cleanup, runner wiring) tek yerde toplaması doğru bir ayrımdır.
- Startup maintenance `listen` sonrasında fire-and-forget başlatılır ve hata logları server start'ı durdurmaz. `startServer()` dönüşündeki `startupMaintenancePromise`, kontrollü shutdown veya testlerde registry kapatılmadan önce await edilerek drain edilebilir.

### [src/rag.ts](src/rag.ts)

Rol:

- Core RAG orchestration
- vector store oluşturma
- retrieval
- prompt assembly
- generation
- response shaping

Mimari yorumu:

- Backend'in asıl aklı burada.
- Vanilla RAG'in runtime kalbi bu dosyada toplanıyor.

### [src/index.ts](src/index.ts)

Rol:

- CLI entrypoint
- registry-backed reindex job başlatma ve çalıştırma

Mimari yorumu:

- Query path ile indexing path'inin ayrılması backend tasarımı açısından doğru.
- CLI artık destructive reset yerine aynı registry/job kurallarını kullanan operator shortcut'ı olarak davranır.

### [src/config.ts](src/config.ts)

Rol:

- runtime configuration
- makine ayarlarının (`MACHINE_ENV`) env'den okunması ve validation, panel ayarlarının varsayılanları (`SETTING_DEFAULTS`), kaldırılmış ayarlar için başlangıç hatası (`assertNoRemovedSettings`)

Mimari yorumu:

- Konfigürasyonun merkezileşmesi backend bakımını kolaylaştırıyor.

### [docker-compose.yml](docker-compose.yml)

Rol:

- Chroma'yı ve backend'i birlikte ayağa kaldırmak. Backend için GitHub Actions'ın ([.github/workflows/ci.yml](.github/workflows/ci.yml)) testlerden sonra yayınladığı hazır `ghcr.io/kmkarakaya/ragstation` imajı çekilir; bu sayede compose dosyası tek başına (repo clone'lanmadan) çalışır. `docker compose up -d --build` çalışma kopyasından build eder.
- `./data` ve `./models` klasörlerini bağlamak (config klasörü yoktur).

Mimari yorumu:

- Vector store dış servis olarak konumlanmış.
- Bu, backend uygulaması ile stateful retrieval storage'ı ayrı tutuyor.

Persistence notu:

- Docker Compose, Chroma verisini repo kokundeki `chroma_data/` klasorune bind mount eder.
- Container icindeki kalici Chroma veri dizini `/data` olarak kullanilir.
- `chroma_data/` Git'e eklenmez; indexlenmis vector store lokal operasyonel state olarak kalir.

### [package.json](package.json)

Rol:

- geliştirme komutları
- build komutları
- backend bağımlılıklarını tanımlama

Mimari yorumu:

- `dev`, `index`, `build`, `start` script'leri Vanilla RAG backend yaşam döngüsünü netleştiriyor.

## 9. Çalışma Modeli ve Operasyonel Modlar

Bu repo üç farklı operasyonel moda sahiptir:

### 9.1 Development Server

Amaç:

- lokal backend'i ayağa kaldırmak

Komut:

- `npm run dev`

Davranış:

- `src/server.ts` doğrudan `tsx` ile çalışır.

### 9.2 Offline Index Build

Amaç:

- veri kaynağını vector store'a yüklemek

Komut:

- `npm run index`

Davranış:

- `src/index.ts` collection ID alan registry-backed reindex akışını çalıştırır; aktif fiziksel collection yerinde silinmez.

### 9.3 Production-like Start

Amaç:

- derlenmiş JS artefact'ları ile çalışmak

Komutlar:

- `npm run build`
- `npm run start`

Davranış:

- TypeScript `dist/` altına derlenir.
- Node derlenmiş `server.js` üzerinden backend'i ayağa kaldırır.

## 10. Bu Repoda Implement Edilen Vanilla RAG Noktaları

Aşağıdaki temel backend noktalarının implement edildiğini söyleyebiliriz:

### 10.1 Implement edildi

- HTTP tabanlı bir backend entrypoint var.
- Request validation var.
- Config tabanlı runtime tuning var.
- Ayrık indexing pipeline var.
- Chunking var.
- Embedding var.
- Chroma tabanlı vector retrieval var.
- Opsiyonel, provider-bağımsız LLM generation var (OpenAI uyumlu herhangi bir chat API'si; chat LLM yoksa retrieve-only).
- Retrieved source'ları API cevabına dahil etme var.
- Query path genelinde Chroma readability/vector search ve chat LLM generation için timeout/abort hardening var.
- Structured operational logging var.

Bu nedenle sistem, "backend olarak çalışan bir Vanilla RAG" sınıfına girmektedir.

## 11. Hâlâ Implement Edilmemiş veya Eksik Kalan Vanilla RAG Backend Noktaları

Bu kısım özellikle önemlidir. Çünkü teori ile repo arasındaki fark burada görünür.

### 11.1 Evaluation ve benchmark loop eksik

Vanilla RAG backend'in pratikte sağlam sayılabilmesi için şu soru cevaplanmalıdır:

"Sistem doğru retrieval ve makul answer quality üretiyor mu?"

Repoda benchmark verisi olmasına rağmen bunu koşan bir backend-side evaluation pipeline yok.

Sonuç:

- mimari çalışıyor
- kalite ölçümü sistematik değil

### 11.2 Test durumu

Repoda otomatik testler vardır: `test/` altında unit testler (config, registry, ingestion, embedding scheduler, indexing, ayarlar, snippet'ler...), `test/acceptance/` altında endpoint/kabul testleri (`npm test`) ve canlı Chroma gerektiren `test/integration/` testleri (`npm run test:integration`). Eşzamanlılık davranışı için ayrı, izole bir yük testi vardır (`npm run test:load`).

Eksik olanlar daha çok kapsam ve kalite ölçümüyle ilgilidir:

- test kapsamının (coverage) ölçülmesi ve raporlanması yoktur
- gerçek bir generation / retrieval kalitesini ölçen otomatik test yoktur (bkz. 11.1)

### 11.3 Retrieval observability durumu

Vanilla RAG backend'te en azından şu görünürlük faydalıdır:

- score'lar
- source ids
- retrieval latency
- generation latency

Repoda retrieval/generation latency iki yerde görünürdür: structured operational logs her zaman `latencyMs` ve ilgili detayları taşır; query/retrieve response'ları her zaman `timings` alanını döndürür (kuyruk, embedding, arama ve üretim süreleri).

### 11.4 Readiness katmanı var, ama gerçek RAG akışını bire bir garanti etmiyor

Repo artık ayrık bir readiness katmanına sahiptir ve iki seviyede şu kontrolleri yapar:

- `GET /ready` (sistem): registry erişilebilir mi, Chroma erişilebilir mi ve tenant'ın chat LLM'i (seçilmişse: provider erişilebilir mi, API key kabul ediliyor mu, model `GET /models` listesinde var mı). Varsayılan bir embedding yoktur; embedding burada denetlenmez.
- `GET /v1/rag/collections/:collectionId/ready` (koleksiyon): aktif index var mı, Chroma'dan okunabiliyor mu ve koleksiyonun kendi embedding'i kullanılabilir mi (`builtin`: model katalogda mı ve indirilmiş mi; `openai-compatible`: servis yapılandırılmış ve erişilebilir mi, API key kabul ediliyor mu, model `GET /models` listesinde var mı); chat LLM seçilmişse onun durumu da eklenir

Bu önemli bir olgunluk artışıdır. Ancak mevcut readiness katmanı yine de gerçek `POST /v1/rag/collections/:collectionId/query` akışını bire bir garanti etmez.

Örneğin:

- Chat LLM kontrolü maliyetsiz bir `GET /models` isteğidir; generation çalıştırmaz (ücretli API'lerde her `/ready` çağrısında maliyet oluşmaması için). Gerçek bir generation smoke test'i yoktur.
- Embedding kontrolü de embedding çalıştırmaz: built-in model ilk indexing'de indirilene kadar sadece uyarı (`EMBEDDING_MODEL_NOT_DOWNLOADED`) verilir ve indirme/yükleme hatası ancak indexing veya sorgu sırasında görünür; embedding servisleri panelde "Test connection" ile (ücretsiz `GET /models`) denenir.
- Model listede görünse bile, retrieved context içeren gerçek generation prompt'u farklı model davranışı gösterebilir
- Provider model listesi sunmuyorsa model adı doğrulanamaz (`CHAT_MODEL_UNVERIFIED`); hatalı bir model ilk `/query` çağrısında `CHAT_PROVIDER_ERROR` olarak görünür

Dolayısıyla readiness implement edilmiştir; fakat gerçek RAG çağrısına daha yakın smoke testler eklenirse operasyonel güven daha da artar.

### 11.5 Full-data indexing

Her re-index, koleksiyonun klasöründeki (alt klasörler dahil) desteklenen tüm dosyaları (`txt`, `md`, `pdf`, `doc`, `docx`) endeksler; örnekleme (sample) limiti yoktur. Klasör yoksa ya da indekslenebilir doküman yoksa iş "doküman yükleyin" diyen açık bir mesajla biter.

### 11.6 Artımlı (incremental) re-index

Her re-index yeni bir fiziksel koleksiyon build eder, ama varsayılan olarak artımlıdır (`mode: "auto"`, [src/indexing/incremental.ts](src/indexing/incremental.ts)): yolu ve SHA-256'sı değişmemiş dosyaların chunk'ları ve vektörleri aktif indeksten kopyalanır, yalnızca değişen ve yeni dosyalar okunup embed edilir. Embedding (provider, model, servis ya da adresi), chunk ayarları, mesafe ölçüsü veya okuma/chunk'lama parmak izi değiştiyse ya da aktif indeks eksik okunursa iş tam yeniden kurulur ve nedeni `fullReason` alanına yazılır; `mode: "full"` (CLI'da `--full`) her şeyi baştan yapar.

Bu şu anlama gelir:

- Tek dosya değişince re-index o dosyanın süresi + bir Chroma kopyası kadar sürer
- Kopyalama sonucu tam re-index ile birebir aynıdır (id, metin, metadata, vektör); bunu testler sınar

Aktif koleksiyon yerinde silinmez; tüm işlemler yeni yaratılan versiyonlu fiziksel koleksiyon (zero-downtime pointer swap) üzerine inşa edilir, başarı halinde pointer değişir ve eski hedef `retiredIndexRetentionMinutes` (Ayarlar > Housekeeping; varsayılan 60 dk, en az 5) sonrasında otomatik temizlenir.

### 11.7 API hardening durumu

Şu backend özellikleri büyük oranda sisteme dahil edilmiştir:

- request id (app katmanından `requestContext` ile dağıtılır)
- auth/tenant (admin girişi her zaman açık; tek organizasyon, `default` tenant)
- versioning (`/v1` endpointleri aktif)
- structured logging (HTTP, query/retrieve, admin reindex/job, index build/job runner ve cleanup akışları aynı event shape'i kullanır)
- concurrency & backpressure (embedding'ler için hedef başına zamanlayıcı: sorgular önce ve birleştirilerek, indeksleme işleri sırayla, servis başına `maxParallelRequests`; generation için chat servisi başına semafor; bekleme kuyruk bekleme süresi ayarı (`queueTimeoutMs`) ile sınırlı)
- payload limit (`1mb` JSON sınır aşımında HTML yerine düzgün `413` hatası dönülüyor)
- request rate limiter (`tenantId:userId:collectionId:operation` anahtarıyla; erişim anahtarlı isteklerde anahtar başına tek kova, okumalar dahil; aşımda `429 RATE_LIMIT_EXCEEDED`)
- timings contract (her retrieve/query response `timings` döndürür)

Admin auth yerleşik kullanıcılarla çalışır (harici kimlik sağlayıcı yoktur); public `/v1/rag` tenant/user bilgisini erişim anahtarından ya da (anahtar zorunluluğu kapatılmışsa) header tabanlı request context'ten alır. Bu nedenle rate limiting tenant/user boyutunu destekler, ancak kimlik doğrulama entegrasyonu ayrı bir üretim gereksinimi olarak kalır.

## 12. Tasarım Trade-off'ları

Bu repo birçok şeyi bilerek basit tutuyor. Bu bir eksiklik olduğu kadar bilinçli bir tasarım tercihidir.

### Trade-off 1: Basitlik vs kalite

Seçilen yol:

- doğrudan similarity search

Kazanç:

- az kod
- hızlı anlaşılabilirlik
- kolay debug

Kayıp:

- retrieval precision sınırlı

### Trade-off 2: Tek orkestratör dosyası vs daha fazla ayrışım

Seçilen yol:

- retrieval + prompt assembly + generation aynı dosyada

Kazanç:

- Vanilla RAG için takip etmesi kolay

Kayıp:

- büyüdükçe service katmanlarına ayrılma ihtiyacı doğar

### Trade-off 3: Full reset index vs incremental updates

Seçilen yol:

- her re-index yeni bir versiyon kurar (blue/green), ama değişmemiş dosyaları aktif versiyondan kopyalar (artımlı); uygunluk koşulları tutmazsa tam yeniden kurulur

Kazanç:

- deterministik sonuç (artımlı sonuç tam re-index ile aynıdır) ve büyük koleksiyonlarda kısa re-index

Kayıp:

- uygunluk kuralları (embedding, chunk ayarları, okuma/chunk'lama parmak izi) bakım ister; okuma veya chunk'lama davranışı değişince `INDEX_FORMAT_VERSION` artırılmalıdır

### Trade-off 4: Lokal model bağımlılığı vs taşınabilirlik

Seçilen yol:

- Embedding için varsayılan olarak backend process'i içinde çalışan built-in ONNX model (`builtin`); istenirse koleksiyon bazında herhangi bir OpenAI uyumlu embedding API'si (`openai-compatible`: lokal Ollama `/v1`, LM Studio, vLLM veya OpenAI)
- Generation için opsiyonel, OpenAI uyumlu herhangi bir chat API'si (lokal Ollama `/v1` veya bulut provider)

Kazanç:

- lokal geliştirme kolaylığı
- varsayılan kurulumda harici servis gerekmez: backend + Chroma yeterlidir; Ollama veya SaaS bağımlılığı yok, chat LLM ve harici embedding seçimi kullanıcıya bırakılır

Kayıp:

- built-in model ilk indexing'de indirilir (~346 MB) ve CPU'da çalıştığı için büyük veri setlerinde GPU'lu harici servislere göre yavaştır
- provider veya model değişikliği koleksiyonun yeniden indekslenmesini gerektirir

## 13. Bu Mimariyi Nasıl Okumalıyız?

Bu repo için en doğru tanım şu olur:

"Bu proje, doküman tabanlı soru-cevap için LangChain + Chroma + değiştirilebilir bir embedding provider'ı (varsayılan olarak process içi built-in model veya OpenAI uyumlu bir embedding API'si) ve opsiyonel olarak OpenAI uyumlu bir chat LLM kullanan, TypeScript/Express ile yazılmış bir Vanilla RAG backend implementasyonudur."

Bu tanım içinde şu iddialar doğrudur:

- backend var
- retrieval var
- generation var
- indeksleme var
- API var
- ayar yönetimi var

Ama şu iddialar henüz doğru değildir:

- ölçümlenmiş kalite güvencesi var
- production-hardening tamamlandı
- benchmark automation var
- test coverage ölçülmüş ve yeterli bulunmuş (testler vardır; coverage ölçülmez)
- olgun retrieval observability mevcut

## 14. Sonuç

Bu repo Vanilla RAG backend'in ana mimari omurgasını başarıyla kurmuş durumda.
Teorik olarak gerekli çekirdek bileşenlerin neredeyse tamamı repoda bir karşılığa sahip:

- source loading
- chunking
- embeddings
- vector storage
- retrieval
- prompt assembly
- generation
- HTTP serving

Dolayısıyla "Vanilla RAG'i backend olarak tanımlayıp implement etme" hedefi büyük ölçüde gerçekleşmiştir.

Eksik kalan kısımlar ise çekirdek mimariden çok sistem olgunluğu ile ilgilidir:

- benchmark/evaluation
- test kapsamının ölçülmesi (testler var; coverage ve kalite ölçümü yok)
- readiness checks
- richer observability
- safer indexing semantics
- API hardening

Bu ayrım önemlidir: proje "yoktan başlangıç" seviyesinde değil, "çalışan baseline backend" seviyesindedir.
