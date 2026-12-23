# Reader — Hibrit Yerel + Bulut Senkronizasyon Planı (Neon PostgreSQL + `pgvector` · Cloudflare R2 / Oracle OCI · Şifreli AI)

> **Tasarım taslağı** Neon, R2/OCI ve eşitlenen kimlik bilgileri bu belgedeki öneridir. Güncel Local/VPS uygulaması SQLite ve yerel disk kullanır. Bulut eşitlemenin uçtan uca uygulandığı doğrulanmadı.

Bu plan, **VPS’in kendi yerel veritabanı ve yerel disk hızını/dayanıklılığını korurken**, aynı verilerin **Neon PostgreSQL (`pgvector`)** ve **Cloudflare R2 / Oracle OCI Object Storage** üzerine de eşzamanlı tutulmasını; böylece herhangi bir ekip arkadaşının (veya senin) kendi bilgisayarında `localhost` başlattığında aynı Firebase hesabıyla giriş yaparak kitapları, okuma ilerlemesini, ayraçları, sohbet geçmişini, wikileri, şifreli AI abonelik oturumlarını ve anlamsal aramayı **buluttan doğrudan çekip kullanabilmesini** hedefler.

---

## 1. Ücretsiz Bulut Yığını (\$0 / ay)

- **Bulut Veritabanı + Vektör Arama:** **Neon PostgreSQL** (Free: 1 GB, 100 CU-saat/ay, 5 dk boşta uyur, istekte otomatik uyanır) + **`pgvector`** eklentisi (`CREATE EXTENSION IF NOT EXISTS vector;`).
- **Bulut Nesne Depolama (PDF, EPUB, Kapaklar, Metinli PDF):**
  - **Cloudflare R2:** 10 GB/ay ücretsiz depolama, **sınırsız \$0 indirme trafiği (egress)**, S3 uyumlu (`@aws-sdk/client-s3`).
  - **Oracle OCI Object Storage (alternatif):** 20 GB Always Free depolama + 10 TB/ay çıkış trafiği, aynı S3 adaptörüyle (`S3_ENDPOINT` değişerek) çalışır.
- **Kimlik Doğrulama:** **Firebase Auth** (Spark ücretsiz plan).
- **Çevrimdışı / Test Modu:** `DATABASE_URL` ve `S3_BUCKET` verilmediğinde mevcut yerel SQLite (`reader.db`) + yerel disk (`uploads/`) tek başına çalışır; 220+ birim/E2E testi çevrimdışı koşar.

---

## 2. Çalışma Modları: VPS Çift Yazım (Local + Cloud) ve `localhost` Bulut Çekimi

```mermaid
flowchart TD
    subgraph VPS["Canlı VPS (Local + Cloud Çift Mod)"]
        VS["Reader Backend"]
        VDB[("Yerel SQLite (reader.db)\nHızlı okuma + yedek")]
        VDISK["Yerel Disk (uploads/)\nTam dosya kopyası"]
        VSYNC["Outbox / Arka Plan Eşitleme"]
        VS --> VDB
        VS --> VDISK
        VS --> VSYNC
    end

    subgraph LOCAL["Arkadaşının veya Senin Bilgisayarın (localhost)"]
        LS["Reader Backend"]
        LCACHE["Yerel LRU Önbellek (uploads/)\nİlk açılışta R2/OCI'den iner"]
        LAI["Yerel .reader-ai (0600)\nAES-256-GCM pull/push"]
        LS --> LCACHE
        LS --> LAI
    end

    AUTH["Firebase Auth (Ortak Proje)"]
    PG[("Neon PostgreSQL + pgvector\n• books, accounts, text_layer_jobs\n• reader_chats, reader_chat_messages\n• reader_wikis, library_maps, library_notes\n• ai_credentials (AES-256-GCM)\n• semantic_chunks (vector + tsvector)")]
    OBJ[("Cloudflare R2 / Oracle OCI (S3)\n• books/<id>/<fileName>\n• covers/<coverName>\n• plans/<id>/text-layer-plans.json")]

    VS & LS --> AUTH
    VSYNC <-->|"Çift yönlü senkron"| PG
    VSYNC <-->|"Upload / Silme / Reconcile"| OBJ
    LS <-->|"Doğrudan okuma/yazma"| PG
    LCACHE <-->|"Stream download / upload"| OBJ
```

### İki Ortamın Rolü

1. **VPS (`STORAGE_MODE=mirror` / `DB_SYNC=mirror` veya doğrudan Postgres + Yerel Disk):**
   - VPS üzerinde hem yerel disk (`uploads/`) hem yerel `reader.db` korunur; okuyucu istekleri yerel diskten sıfır ağ gecikmesiyle servis edilir.
   - Her değişiklik (kitap yükleme, kapak güncelleme, okuma konumu, ayraç, sohbet, wiki, metinli PDF/EPUB, silme) yerel kayda ek olarak **Neon PostgreSQL** ve **Cloudflare R2 / Oracle OCI**’ye de yazılır.
   - Bir `localhost` istemcisi bulutta değişiklik yaptığında (ör. yeni kitap yüklediğinde veya sayfa ilerlettiğinde), VPS açılışta ve periyodik/istek bazlı senkronizasyonla yeni kayıtları ve eksik dosyaları buluttan yerel önbelleğine çeker.
   - Geçici ağ kesintisinde VPS yerel çalışmayı sürdürür, bekleyen bulut yazımlarını kuyrukta (`sync_outbox`) tutup bağlantı gelince tamamlar.
2. **Herhangi Bir `localhost` (`DATABASE_DRIVER=postgres`, `STORAGE_DRIVER=s3`):**
   - Arkadaşın veya sen kendi bilgisayarında projeyi `localhost` olarak başlattığında doğrudan ortak **Neon PostgreSQL**’e bağlanır; `uploads/` klasörü boş bile olsa bir kitabı ilk açtığında PDF/EPUB dosyası **R2 / OCI**’den akışla yerel önbelleğe (`LOCAL_CACHE_MAX_GB`) indirilir ve sonraki sayfalarda diskten anında okunur.
   - `layout-cache/` ve `uploads/pdf/<id>/page-*.png` gibi yeniden üretilebilen render önbellekleri buluta atılmaz; her makine gerektiğinde yerel üretir.

---

## 3. Neon PostgreSQL + `pgvector` Şeması

Mevcut [database.js](../local/src/config/database.js) içindeki 10 tablo (`meta`, `books`, `accounts`, `text_layer_usage`, `text_layer_jobs`, `reader_chats`, `reader_chat_messages`, `reader_wikis`, `library_maps`, `library_notes`) PostgreSQL uyumlu tiplerle (`BIGSERIAL`, `JSONB`, `BIGINT`) açılır ve 2 yeni tablo eklenir:

### A. Şifreli AI Oturumları (`ai_credentials`)
```sql
CREATE TABLE IF NOT EXISTS ai_credentials (
    uid TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    iv BYTEA NOT NULL,
    tag BYTEA NOT NULL,
    ciphertext BYTEA NOT NULL,
    updated_at BIGINT NOT NULL
);
```
- **Şifreleme:** `.env` içindeki `AI_CREDENTIALS_KEY` (32 byte base64) + kullanıcı başına `HKDF-SHA256(masterKey, salt=uid, info="reader-ai-creds-v1")` → **AES-256-GCM** (`AAD = "${uid}:${version}"`).
- **Paketlenen dosyalar:** `pi/auth.json` (Gemini Ultra, ChatGPT, Claude, Grok OAuth token’ları), `pi/device-id`, `pi/gemini-mode.txt`, `pi/mcp.json` ve `pi/antigravity/*` (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`).
- **Eşitleme:** `/api/ai/accounts` veya ilk AI isteğinde DB’deki `version` yerel `.sync-version`’dan yeniyse şifre çözülüp `0o600` izinle `.reader-ai/<hash(uid)>/pi/` altına yazılır. `connect`, `disconnect` veya token yenilemesinde dosya değiştiyse yeni sürüm iyimser kilitle (`WHERE uid = $1 AND version = $2`) DB’ye yazılır.

### B. Tek Sorguda Spoiler Güvenli Hibrit + Vektör Arama (`semantic_chunks`)
```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS semantic_chunks (
    id BIGSERIAL PRIMARY KEY,
    uid TEXT NOT NULL,
    book_id TEXT REFERENCES books(id) ON DELETE CASCADE,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('book', 'wiki', 'vault')),
    rel_path TEXT,
    volume INTEGER,
    page INTEGER,
    section_index INTEGER,
    is_nonfiction BOOLEAN NOT NULL DEFAULT FALSE,
    content_hash TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', coalesce(title, '') || ' ' || content)) STORED,
    embedding VECTOR(768) NOT NULL,
    updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS semantic_chunks_uid_book ON semantic_chunks (uid, book_id, source_kind);
CREATE INDEX IF NOT EXISTS semantic_chunks_tsv_gin ON semantic_chunks USING GIN (tsv);
CREATE INDEX IF NOT EXISTS semantic_chunks_vec_hnsw ON semantic_chunks USING hnsw (embedding vector_cosine_ops);
```
- Kurgu kitaplarda okuma konumu sınırı (`WHERE uid = $1 AND (is_nonfiction = TRUE OR volume < $2 OR (volume = $2 AND page <= $3))`) doğrudan SQL sorgusunda uygulanır; ilerideki sayfalar veya sonraki ciltler arama sonucuna sızmaz.
- Kurgu dışı eserlerde (`is_nonfiction = TRUE`) tüm kitap ve kütüphane serbestçe taranır.
- Embedding üretimi takılabilir arayüzle çalışır: hafif yerel model (`embeddinggemma-300M`, 768 boyut) veya ücretsiz Gemini Embedding API (`GEMINI_API_KEY` varsa yerel RAM tüketimi sıfır).

---

## 4. `.env` Yapılandırması

Git’e yalnız `.env.example` konur; gerçek `.env` ekip arkadaşlarına güvenli kanaldan paylaşılır:

```env
# Veritabanı: sqlite (yalnız yerel) | postgres (Neon) | mirror (VPS: yerel SQLite + Neon senkron)
DATABASE_DRIVER=postgres
DATABASE_URL=postgresql://user:pass@ep-xxxx.eu-central-1.aws.neon.tech/neondb?sslmode=require

# Depolama: local (yalnız disk) | s3 (Cloudflare R2 / Oracle OCI) | mirror (VPS: yerel disk + R2/OCI senkron)
STORAGE_DRIVER=s3
S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
S3_REGION=auto
S3_BUCKET=reader-books
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
LOCAL_CACHE_MAX_GB=2

# Şifreli AI Oturum Eşitleme (32 byte base64)
AI_CREDENTIALS_KEY=...

# Firebase Auth (ortak proje)
FIREBASE_PROJECT_ID=...
FIREBASE_API_KEY=...
FIREBASE_AUTH_DOMAIN=...
FIREBASE_MESSAGING_SENDER_ID=...
FIREBASE_APP_ID=...
DISABLE_AUTH=false
```

---

## 5. Uygulama Fazı (Faz 6)

1. **Adım 6.1 — Çift Sürücülü + Mirror `db` Katmanı (`local/src/config/database.js`):** `sqlite`, `postgres` (`pg` + `pgvector`) ve VPS `mirror` eşitleme desteği; 6 modelin (`book`, `account`, `text-layer-job`, `chat`, `wiki`, `library`) ortak `async` adaptöre geçirilmesi.
2. **Adım 6.2 — `StorageService` (`local/src/services/storage.service.js`):** `local`, `s3` (R2/OCI) ve VPS `mirror` sürücüleri; `ensureLocal`, stream upload/download, `LOCAL_CACHE_MAX_GB` LRU temizliği ve kitap/kapak/edition/silme akışlarına bağlanması.
3. **Adım 6.3 — Şifreli `AiCredentialsModel` (`local/src/models/ai-credentials.model.js`):** `AI_CREDENTIALS_KEY` ile AES-256-GCM pull/push ve iyimser sürüm kilidi.
4. **Adım 6.4 — `SemanticSearchService` (`local/src/services/ai/vault/pgvector-search.service.js`):** `semantic_chunks` tablosuna `content_hash` artımlı indeksleme + tek SQL sorgusunda spoiler-güvenli `pgvector` + `tsvector` hibrit araması.
5. **Adım 6.5 — Evrensel AI Kurulum Betiği (`ai:setup`):** Windows/Linux/macOS uyumlu `local/scripts/setup-ai.js` *(Faz 5 sonrası `main`’de hazır)*.
6. **Adım 6.6 — Doğrulama:** İki ayrı boş `DATA_DIR` + VPS `mirror` simülasyonunda aynı Neon DB, R2/OCI bucket ve `AI_CREDENTIALS_KEY` ile kitap yükleme, ilerleme, ayraç, sohbet, wiki, AI oturum eşitleme ve spoiler-güvenli `pgvector` araması uçtan uca test edilir.

> [!WARNING]
> **Teknik sınırlar:**
> - İki makineden *aynı saniyede* aynı AI sağlayıcısında OAuth token yenilemesi yapılmamalı (refresh token rotation çakışması).
> - Gemini Pro (`agy` ACP) için hedef makinede `npm --prefix local run ai:setup` çalıştırılmalıdır; Pi üzerindeki Gemini Ultra, ChatGPT, Claude ve Grok ise saf JSON `auth.json` ile doğrudan tüm işletim sistemlerinde çalışır.
> - `.env` içindeki `AI_CREDENTIALS_KEY`, `DATABASE_URL` ve S3/R2 anahtarları Git’e asla eklenmemeli, dönem sonunda yenilenmelidir.
