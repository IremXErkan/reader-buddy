# Reader geliştirme günlüğü

> Bu, özel geliştirme deposundaki günlüğün yayımlanan kopyasıdır. Sunucu adresi ve hesap adı gibi ayrıntılar genellendi (`<sunucu>`). Kayıtlarda adı geçen bazı iç plan dosyaları (`docs/superpowers/`, `docs/intent/`, `docs/agents/memory/`) ile `ocr-tests/` bu kopyada yoktur.

Kayıtlar eskiden yeniye sıralanır. Yeni oturumda önce son kaydı oku. Yol haritası kökteki [todo.md](todo.md) dosyasındadır.

## 2026-12-12 · main · Hosting planı ve kişisel yapay zekâ hesapları

**Kaldığımız yer** — Yerel prototip hazır. Bir sonraki doğrulama, iki ayrı Reader kullanıcısının tarayıcıdan kendi sağlayıcı hesabına izin verip aynı kitap örneği üzerinde sohbet ve wiki yanıtı alması. Bugün hiçbir sunucuya dağıtım yapılmadı. Barındırma kararını kullanıcı arkadaşlarıyla değerlendirecek.

### Kullanıcının hedefi ve değişen kararlar

- Okul projesi için ev bilgisayarına bağımlı olmayan, 7/24 açık, düşük maliyetle başlayıp büyüyebilen bir servis isteniyor. Günlük sayfa sayısı ve kesin bütçe henüz belirlenmedi.
- Kullanıcı telefondan veya bilgisayardan yalnızca tarayıcıyla bağlanacak. Reader hesabına girdikten sonra **Yapay zekâ → Hesaplar → Claude ile giriş yap** gibi bir seçenekle kendi sağlayıcı hesabını bağlayacak. Her kullanıcı kendi yetkisi ve kotasıyla sohbet ve wiki kullanacak. Sunucu sahibinin açık hesapları paylaşılmayacak.
- İlk öneri Pi AI + OpenRouter OAuth idi. OpenRouter bakiyesi, kullanıcının mevcut sağlayıcı aboneliğinden ayrı olduğu için bu deneyde sağlayıcıların kendi komut satırı istemcileri seçildi. İstemciler sunucuda, yalnız işlem sırasında çalışıyor. Kullanıcının cihazına yardımcı uygulama kurulmuyor.
- GitHub ile `git pull --ff-only` yapıldı. Başlangıç sürümü `564d0b8` üzerinden `8beda6e` sürümüne gelindi. Yapay zekâ hedefleri kökteki [todo.md](todo.md) dosyasının 1–6. bölümlerinde. Öncelik kişisel hesap bağlantısını doğrulamak.

### Bugün uygulanan akış

```mermaid
flowchart TD
    B["Telefon veya bilgisayar tarayıcısı"] --> R["Reader · Hesaplar, Sohbet, Wiki"]
    R --> F["Reader oturumu · Firebase Auth"]
    F --> A["Node.js / Express · kullanıcı ve kitap denetimi"]
    A --> P["Kullanıcı ve sağlayıcıya özel profil"]
    P --> C["Claude Code"]
    P --> O["Codex"]
    P --> G["Antigravity CLI"]
    P --> X["Grok CLI"]
    B -->|Giriş ve izin| S["Sağlayıcının onay sayfası"]
    A -->|Yanıt akışı| R
```

| Sağlayıcı | Denenen sunucu istemcisi | Giriş ve gözlenen sonuç |
| --- | --- | --- |
| Claude | `claude` 2.1.301 | Sağlayıcının onay bağlantısı ve tek kullanımlık kod alanı açıldı. Ayrı model denemesinde Claude Code abonelik erişimi reddedildi. Kullanıcı Pro aboneliğinin etkin olmayabileceğini belirtti. Sebep doğrulanmadı. Aktif abonelikle yeniden dene. |
| ChatGPT | `codex` 0.160.0 | Cihaz kodu gösterildi. Mevcut istemci oturumuyla ayrı denemede örnek pasajdan wiki yanıtı alındı. |
| Gemini | `agy` 1.5.30 | Google onay bağlantısı ve kod alanı açıldı. Ayrı model denemesinde örnek pasaj sorusu doğru yanıtlandı. |
| Grok | `grok` 2.0.15 | Cihaz onayı bağlantısı bu sürümde `cursor.com` üzerinden açıldı. Kullanıcı izni ve model yanıtı bekliyor. Windows paketi imza ve SHA-256 kontrolü sonrası yalnız `local/.tools/` altına kuruldu. |

**Doğrulama sınırı** — Dört gerçek istemciyle tarayıcıdan giriş başlatıldı. Kişisel izin, yeniden başlatma sonrası oturumun korunması ve Reader üzerinden gerçek yanıt alma zinciri dört sağlayıcı için de açık. Başarılı ChatGPT ve Gemini çağrıları doğrudan istemci denemeleriydi. Giriş sayfasının açılması, model kullanım hakkını tek başına kanıtlamıyor.

- [Arayüz](reader-core/reader-chat.js) ve [okuyucu](reader-core/reader-app.js) her kitap ve sağlayıcı için ayrı sekme belleği kullanıyor. En fazla 12.000 karakterlik seçimi veya okuma konumundan itibaren 4.000 karakteri düzenleyip göndermek mümkün. Sohbet son dört soru ve yanıtı kullanıyor. Wiki yalnızca gönderilen pasajdan bir madde üretiyor. Kalıcı sohbet, kitap çapında analiz ve spoiler koruması henüz yok.
- [HTTP rotaları](local/routes/ai.js) ve [istemci sürücüsü](local/ai-cli.js) Local ve VPS için ortak. Tek kullanımlık onay kullanıcıya, sağlayıcıya ve bekleyen girişe bağlı. Profiller `DATA_DIR/.reader-ai/` altında tutulur. Bağlantıyı kesmek Reader profilini siler. Windows’ta agy boş profilde bile ortak Google oturumunu gördüğü için `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` kullanıldı. Dört boş profilin de oturumsuz başladığı görüldü.
- [Yerel çalıştırma](local/README.md) için depo kökünden `npm --prefix local start` ve `http://localhost:3000` kullanılır. Bu makinedeki denemede sunucu yalnızca `127.0.0.1` üzerinde, Reader girişi açık çalıştırıldı. Yeni kurulumda CLI dosyaları ayrıca kurulmalı. Profil dizinleri ve yerel araçlar Git dışında.

### İlk barındırma seçeneği · Raspberry Pi veya tek VPS

```mermaid
flowchart TD
    U["Uzak tarayıcı"] --> H["Alan adı · Cloudflare HTTPS"]
    H --> T["Cloudflare Tunnel veya yerel TLS proxy"]
    T --> R["Reader VPS modu · 127.0.0.1:3000"]
    R --> F["Firebase Auth"]
    R --> D[("Kalıcı disk · SQLite ve kitaplar")]
    R --> Q["Kalıcı OCR kuyruğu"]
    Q --> CPU["Sunucunun işlemcisi"]
    Q -.-> GPU["İsteğe bağlı uzak GPU işçisi"]
    R --> P["Kişisel CLI profilleri"]
    P --> L["Claude · ChatGPT · Gemini · Grok"]
```

Bu şema **kurulum planıdır**. [VPS yapılandırmasında](vps/README.md) Firebase girişi açık olmalı. `READER_AI_ORIGIN=https://kitap.example.org` yerine gerçek HTTPS kökeni yazılmalı. Yerel proxy dış `Host` değerini koruyup `X-Forwarded-Proto: https` göndermeli. `/api/ai/*` için önbellekleme, yanıt tamponlama ve istek gövdesi kaydı kapalı tutulmalı. Pi üzerinde ARM64 CLI uyumluluğu, bellek ve OCR hızı ölçülmedi. Bir alan adına bağlamak tek başına sağlayıcı oturumlarını oluşturmaz.

Mevcut sistem tek Node.js süreci, SQLite, disk ve [kalıcı iş kuyruğu](local/text-layer-jobs.js) kullanıyor. Metinsiz PDF önce metinli PDF’ye, istenirse EPUB’a çevriliyor. Ekonomik düzey Tesseract ve PP-OCR doğrulamasıyla CPU’da, Dengeli PP-OCR ile CPU’da veya uzak işçide çalışır. [VPS kodu](local/text-layer-editions.js) En yüksek düzeyi uzak GPU işçisine yönlendiriyor. Mevcut [işçi](compute/worker.py) ve [iş alma API’si](local/routes/compute.js) korunabilir. Ev bilgisayarından bağımsız En yüksek düzey için bulut işçisi uyarlaması gerekiyor.

### Büyüme planı · ilk görüşmedeki hedef mimari

```mermaid
flowchart TD
    U["Web ve mobil kullanıcılar"] --> CF["Cloudflare · HTTPS ve CDN"]
    CF --> API["Reader API · Node.js / Express"]
    API --> DB[("PostgreSQL")]
    DB --> V["pgvector · anlamsal arama"]
    API --> S[("S3 uyumlu dosya deposu veya R2")]
    API --> Q["Kalıcı iş kuyruğu"]
    API --> AI["Ortak yapay zekâ servisi"]
    Q --> CPU["CPU OCR işçileri"]
    Q --> GPU["İş geldikçe GPU işçileri"]
    Q --> W["Kitap analiz işçileri"]
    CPU --> S
    GPU --> S
    W --> AI
    W --> DB
    AI --> M["OpenAI · Claude · Gemini · Grok"]
```

1. Mevcut Oracle makinesinin kapasitesini ölç. Yeni VPS için konuşulan örnek Ubuntu LTS, 8 vCPU, 16 GB RAM, 160 GB NVMe ve Avrupa konumuydu. Hetzner CX43 adaylardan biri. Docker Compose ve Caddy düşünüldü.
2. İş yükü büyüyünce kitapları R2/S3’e, verileri ve iş kuyruğunu PostgreSQL’e taşı. İş sahiplenme, süre yenileme, ilerleme, iptal ve yeniden deneme davranışını koru. OCR imajını ayır. Kaynak değişmedikçe önceki sonuçları kullan ve aynı PDF’in tekrar tekrar indirilmesini önle.
3. CPU ve GPU işçilerini kuyruk bekleme süresine göre bağımsız artır. Runpod Serverless bir aday. Sayfa süresi, CPU/RAM, API gecikmesi, eşzamanlı sohbet, kitap maliyeti ve hesap başına limitleri izle.
4. API süreçlerini çoğaltmadan önce yerel oturum, kilit, kota ve bekleyen girişleri süreçler arasında güvenli yönet. Gerektiğinde yük dengeleyici, ayrı veritabanı ve Redis değerlendir. Kubernetes başlangıç için ertelendi.

**Görüşmedeki örnek bütçe** — Satın alma öncesinde fiyatları yeniden kontrol et. [VPS](https://www.hetzner.com/cloud/cost-optimized/) için aylık 16–30 €, depolama ve yedekler için 2–10 $, [Runpod](https://www.runpod.io/pricing) L4 grubunda 20 saat × 0,75 $ = 15 $ varsayıldı. Toplam 16–30 € + 17–25 $. Alan adı, vergi, IPv4, trafik ve model ücretleri ayrıca değerlendirilecek.

**OCR kapasite hesabı** — İlk hesaplayıcıda örnek olarak günde 500 sayfa, 4 saatlik bitiş hedefi ve %20 GPU payı seçildi. CPU’da 400 × 10 saniye ≈ 1,11 işçi-saat/gün. GPU’da 100 × 4 saniye ≈ 0,11 işçi-saat/gün. Bu varsayımlarla birer işçi yeterli, 30 günlük GPU süresi 3,33 saat ve L4 hesabı 2,50 $. Bu ayrı senaryoda gerçek sayfa süreleri, [model yükleme ve bekleme maliyeti](https://docs.runpod.io/serverless/pricing) henüz ölçülmedi.

### İlk LLM önerisi ve otomatik wiki planı

```mermaid
flowchart TD
    R["Reader"] --> L["Ortak LLM servisi"]
    L --> P["Pi AI"]
    P --> OR["OpenRouter OAuth"]
    P --> D["Doğrudan sağlayıcı API’leri"]
    P --> SUB["Desteklenen abonelik bağlantıları"]
    OR --> M["GPT · Claude · Gemini · Grok"]
    D --> M
    SUB --> M
    L --> A["Sohbet · wiki · bilgi haritası · çeviri"]
```

[Pi AI](https://github.com/earendil-works/pi/tree/main/packages/ai) ve [OpenRouter OAuth](https://openrouter.ai/docs/guides/overview/auth/oauth) ileride alternatif olabilir. Görev başına model seçimi, harcama sınırı, kota dolunca duraklatma ve devam etme açık işler. Sağlayıcının kendi sohbet uygulamasından Reader kitaplarına erişmek için MCP sunucusu da konuşuldu. Bunlar bugünkü CLI prototipine eklenmedi.

```mermaid
flowchart TD
    B["Kitap yükleme"] --> T{"Okunabilir metin var mı?"}
    T -->|Hayır| O["OCR ile metin katmanı"]
    T -->|Evet| E["Metin çıkarımı"]
    O --> E
    E --> CH["Bölüm ve paragraf ayrımı"]
    CH --> EM["Metin vektörleri"]
    CH --> EX["Kişi, kavram ve olay çıkarımı"]
    EM --> V[("pgvector")]
    EX --> F[("Kaynaklı bilgiler")]
    F --> W["Wiki sürümleri"]
    F --> G["Bilgi grafiği"]
    V --> S["Okuma konumu filtresi"]
    W --> S
    G --> S
    S --> C["Sohbet ve okuyucu"]
```

Kitabı bir kez analiz et. Sorularda yalnız ilgili kaynakları getir. [Okuma konumunu](reader-core/reader-position.js) sorgu sırasında uygula. Örneğin üçüncü bölümdeki okuyucu için sekizinci bölümde açıklanan zarfın göndericisi arama, wiki başlığı, grafik veya geçmiş mesajlardan model bağlamına girmemeli. Planlanan kayıtlar kitap parçaları, vektörler, kaynaklı olgular, ilişkiler, wiki sürümleri, konuşmalar, mesajlar, kullanıcı bağlantıları, işler ve kullanım maliyetleri.

### Doğrulama ve sonraki oturum

- `node --test local/ai.test.js local/server-assets.test.js local/firebase-auth.test.js local/account-api.test.js` ile **30/30 test geçti**. İki kullanıcı ve tek kullanımlık onay akışı kontrollü istemciyle, VPS erişim sınırı imzalı test kimlikleri ve proxy başlıklarıyla denendi. Windows’ta SQLite kilidi için test sunucusu veri temizliğinden önce kapatıldı.
- Chromium’da dört gerçek giriş akışı başlatıldı. HTML seçimi, 10 sayfalık PDF’de açık sayfanın alınması ve 360 piksel genişlik kontrol edildi. Giriş sonrası sohbet, wiki ve bağlantı kesme arayüzünde kontrollü yanıtlar kullanıldı. Kimliksiz hesap isteği 401 döndü.
- Tam `check`, gerçek OCR hız testi, Raspberry Pi, canlı alan adı ve Cloudflare Tunnel denemesi yapılmadı. GitHub’a push, elle tetiklenen [VPS dağıtımını](.github/workflows/deploy.yml) başlatmaz.
- [AGENTS.md](AGENTS.md) artık her push öncesinde bu günlüğe sohbet özeti eklenmesini istiyor. VPS belgesindeki En yüksek OCR düzeyinin nerede çalıştığı bilgisi kodla uyumlu hale getirildi.
- **Sonraki adım** olarak iki kullanıcıyla gerçek izin ve model yanıtı, bağlantı kesme ve yeniden başlatma denemelerini bitir. Sonra barındırma kararını ölçümlerle ver. Herkese açmadan önce kullanıcı süreçlerini işletim sistemi düzeyinde ayır ve kimlik bilgilerini yenile. Günlüğe hiçbir kimlik bilgisi ekleme.

## 2026-12-15 17:01 (+03:00) · main · Kalıcı Wiki, kütüphane haritası, Node TTS ve PDF konum düzeltmeleri

**Kaldığımız yer** — Sağ sohbet paneli, `/wiki` kalıcı kitap wikisi ve bağlantıları, `/wiki?library` agentic kütüphane haritası, Python’dan arındırılmış Node `msedge-tts` akışı ve PDF metin konumu/içindekiler düzeltmeleri çalışma ağacında hazır ve `npm --prefix local test` (185/185) ile doğrulandı. Önceki Codex oturumu push sırasında kota sınırına takıldığı için devir notu ve GitHub push’u bu oturumda tamamlandı; tarayıcı/Chromium paketi (`test:reader`) ve tam `check` bu oturumda kullanıcı isteğiyle çalıştırılmadı.

### Kullanıcının istekleri ve değişen tercihler

- **Telefonda sürtünmesiz test:** Geçici HTTPS tüneli için ek adım istenmedi; prototipleme aşamasında hızlı erişim tercih edildi. Yerel `DATA_DIR` için VPS yedeği kullanıldı (Git dışında).
- **Varsayılan sağlayıcı ve model seçimi:** Gemini bağlı hesaplarda varsayılan yapıldı; GPT kotasının kod geliştirme için kalması istendi. Chat, tek kitap wikisi ve kütüphane haritasında ayrı Gemini model seçimi (`Neon`, `Hydrogen`, `Carbon`) eklendi.
- **Kalıcı Wiki, bağlantılar ve agentic inceleme:** Wiki ayrı `/wiki` sayfasına taşındı; sürümler kalıcı hale getirildi, maddeler arası `[[Başlık]]` / `[[Başlık|görünen ad]]` bağlantıları ve harita eklendi. `/wiki?library` için modelin tüm metinleri örneklemeden agentic `read`/`find` talepleriyle incelemesi istendi.
- **Sesli okuma (TTS) akışı:** Başlangıç gecikmesi ve takılmalara karşı varsayılan olarak sayfa dilindeki hızlı tek dilli ses seçildi (elle seçilen sesler korunuyor). Sunucu tarafında Python `speech-worker.py` kaldırılıp saf Node `msedge-tts` paketine geçildi.
- **PDF metin konumu:** Düz Metin aktarımında sayfadaki yalnız blokların (ör. ortalı ithaf) ve içindekiler başlık-numara satırlarının kaynak koordinat ve yapısını koruması istendi.

### Uygulanan mimari (Local ve VPS ortak)

```mermaid
flowchart TD
    R["Okuyucu · reader-app.js"] --> C["Sağ Sohbet Paneli · reader-chat.js"]
    R --> W["/wiki & /wiki?library · reader-wiki.js"]
    R --> T["Sesli Okuma · reader-tts.js + msedge-tts"]
    R --> P["PDF Düz Metin · pdf-layout-core.mjs"]
    C --> API["/api/ai/* · local/routes/ai.js"]
    W --> API
    API --> WIKI["reader-wiki.js · SQLite reader_wikis"]
    API --> LIB["library-wiki.js + library-agent.js · SQLite library_maps/notes"]
    LIB -->|Taranmış eksik PDF| OCR["Kalıcı OCR Kuyruğu · Dengeli"]
    API --> CLI["ai-cli.js · agy (--model seçimi) / diğer CLI'lar"]
```

- **Kişisel AI ve sohbet paneli (`reader-core/reader-chat.js`, `local/ai-cli.js`, `local/routes/ai.js`, `local/index.html`, `local/style.css`, `local/script.js`):** Sohbet paneli kitap adı, okuma konumu ve seçili/görünür pasajla sağdan açılır; geçmiş okuma konumuna göre filtrelenir. `chooseModel` ile yalnız izinli Gemini modelleri (`geminiModels`) `--model` argümanına geçirilir; bağlı sağlayıcı yoksa başka sağlayıcıya otomatik geçilmez.
- **Kalıcı kitap wikisi ve bağlantılar (`local/reader-wiki.js`, `reader-core/reader-wiki.js`, `reader-core/wiki-sources.js`, `reader-core/wiki-links.js`, `reader-core/wiki-map.js`, `reader-core/reader-app.js`, `local/server.js`):** `/wiki` rotası ve `reader_wikis` tablosu eklendi. EPUB/HTML sınır metinleri okuyucunun kendi sütun ölçümünden (`measureOffscreenPages` `onPages` / `pageTexts`) alınır; `?page=N&from=wiki` bağlantısı konumu ilerideki cihaza sıçratmadan açar. İsteğe bağlı Apple Books önceki cilt tanıtımı (`previousVolumes`), kaynak/alıntı eşleme denetimi (`parseWiki`), `[[...]]` ve tam ad bağlantıları (`wikiLinks`) ile SVG haritası (`mountWikiMap`) uygulandı.
- **Agentic kütüphane haritası (`local/library-wiki.js`, `local/library-agent.js`, `reader-core/wiki-library.js`, `local/book-search.js`):** İşaretlenen dersler tam metin, diğer PDF’ler son okunan sayfa, EPUB’lar bitmiş omurga öğeleriyle sınırlandırılır. `library-agent.js` metni parçalar; Gemini’nin JSON içindeki `read`/`find` istekleri yalnız izinli kaynaklarda çalıştırılır ve notlar birebir alıntıyla doğrulanır (`library_notes`, `library_maps`). Eksik taranmış PDF sayfaları mevcut Dengeli OCR kuyruğuna yönlendirilir; aynı SHA-256’ya sahip kopyalar tek kez incelenir.
- **Node Edge TTS ve akış tamponlama (`local/speech.js`, `local/edge-speech.js`, `local/package.json`, `local/package-lock.json`, `local/document-ocr-requirements.txt`, `reader-core/reader-cloud-speech.js`, `reader-core/reader-tts.js`):** `local/speech-worker.py` silindi; `msedge-tts` (`^2.1.1`) kullanılıyor (`DISABLE_SPEECH=true` ile kapatılır). PDF açılışında genel `document.fonts.ready` beklemesi kaldırıldı; kısa bloklar `speechBatches` ile gruplandı, boş sayfa ötesi ön yükleme ve hatalı ön yükleme yuvasının serbest bırakılması düzeltildi.
- **PDF OpenJPEG WASM ve kaynak konumu (`local/pdf-text.js`, `local/text-layer/common.mjs`, `local/text-layer/pipeline.mjs`, `compute/worker.py`, `local/document-ocr.js`, `reader-core/pdf-layout-core.mjs`, `reader-core/pdf-layout-view.js`, `reader-core/pdf-layout.css`, `reader-core/pdf-reader.js`, `reader-core/pdf-viewer.js`, `reader-core/pdf-graphics.mjs`, `local/pdf-text-panel.js`):** Node PDF.js görüntüleme ve OCR için `WASM_URL` (`pdfjs-dist/wasm/`) bağlandı (`PIPELINE_VERSION` 29, `NATIVE_LAYOUT_VERSION` 45). `positionNativeBlocks` tekil metin adalarının yatay/dikey kaynak konumunu korur; `joinContentsRows` içindekiler satırlarını sayfa numaralarıyla (`tocNumber`) eşleyip noktalı kılavuzlardan sahte figür üretilmesini önler. x64 CPU PyTorch kurulumunda CPU tekerlek dizini (`--index-url .../whl/cpu`) eklendi.
- **Dokümantasyon ve test kapsamı:** `AGENTS.md`, `docs/agents/contracts.md`, `docs/agents/incident-log.md`, `local/README.md`, `vps/README.md` güncellendi; `local/reader-wiki.test.js`, `local/library-wiki.test.js`, `tests/reader-core/reader-cloud-speech.test.mjs` eklendi ve ilgili birim/entegrasyon testleri güncellendi.

### Doğrulama ve kalan sınırlar

- **Bu oturumda doğrulanan:** `npm --prefix local test` ile **185/185 test geçti** (~23 sn; PDF düzen/metin/EPUB, kütüphane deposu/arşiv, Firebase auth, kişisel AI, kitap wikisi, kütüphane haritası, Node `msedge-tts`, Edge speech, kitap arama, hesap/API, upload kuyruğu, TTS metin ve bulut ses tamponlama).
- **Bu oturumda çalıştırılmayanlar:** Tarayıcı/Chromium testleri (`tests/reader.test.cjs`, `tests/extension.test.cjs`), tam `npm --prefix local run check` paketi, gerçek `agy` model çağrıları ve gerçek OCR çıkarımı bu teslimde çalıştırılmadı.
- **Planlanan / henüz doğrulanmayan:** Raspberry Pi veya tek VPS + Cloudflare Tunnel ile canlı alan adı üzerinden çok kullanıcılı testler yapılmadı (GitHub push’u elle tetiklenen `deploy.yml` iş akışını başlatmaz).
- **Sıradaki somut adım:** Tarayıcı testlerini (`test:reader`) çalıştırmak, iki ayrı kullanıcıyla canlı izin/model yanıtı/bağlantı kesme akışlarını doğrulamak; herkese açmadan önce kullanıcı CLI profillerini işletim sistemi düzeyinde ayırıp kimlik bilgilerini yenilemek.

## 2026-12-15 20:36 (+03:00) · main · Kalıcı çoklu sohbet, bağlam penceresi belleği ve agentic kitap/seri araması

**Kaldığımız yer** — Kalıcı çoklu sohbet geçmişi, taşan turlar için otomatik özet sıkıştırmalı bağlam penceresi, kitap/seri/ders notları arasında `<reader_action>` araç döngüsüyle spoiler güvenli arama/okuma ve tıklanabilir kaynak atlaması `main` dalında tamamlanıp `npm --prefix local test` (190/190) ile doğrulandı. Kullanıcı isteği üzerine bu sürüm `main`’e gönderildikten sonra **Pi harness (Oh My Pi)** entegrasyonu için yeni `pi` dalı açılacak.

### Kullanıcının istekleri ve gerekçeler

- **Kalıcı sohbet listesi ve tam geçmiş:** ChatGPT/Antigravity tarzında geçmiş sohbetlerin listelenmesi, yeni sohbet açılması, yalnız son 4 soruyla sınırlı kalınmayıp tüm mesajların saklanması ve silme kararının kullanıcıda kalması istendi.
- **Bağlam penceresi ve kavram/seri/ders notu araması:** *Sapiens*’in dizin sayfasında `"peugeot ne"` sorusunun yalnızca ekrandaki 733 karakter yüzünden yanıtlanamaması üzerine modelin kitap içinde arama/okuma yapması; *Harry Potter 5* okurken 1. kitaptaki bilgiyi bulabilmesi; ders notları ve istenen diğer kitapların bağlam olarak seçilebilmesi istendi.
- **Sonraki mimari karar (`pi` dalı planı):** Aynı sohbette Gemini ile başlayıp GPT ile devam edebilmek, web araması dahil yerel/MCP araçlarını kısıtlamadan kullanabilmek ve spoiler korumasını sistem promptuna taşımak için `main` push’undan sonra `pi` dalı açılıp Pi harness birincil, ayrı CLI’lar fallback yapılacak.

### Uygulanan değişiklikler (Local ve VPS ortak)

```mermaid
flowchart TD
    UI["reader-chat.js · Sohbet listesi + Bağlam + Kaynak çipleri"] --> API["/api/ai/chats/* & /:provider/ask · routes/ai.js"]
    API --> STORE["chat-store.js · SQLite reader_chats / messages + compactOverflow"]
    API --> AGENT["chat-agent.js · <reader_action> döngüsü"]
    AGENT --> BOOKS["chat-books.js · Seri tespiti + Okuma/Spoiler sınırı"]
    BOOKS --> SEARCH["reader-search.js + book-search.js + pdfText"]
    AGENT --> CLI["ai-cli.js · Sağlayıcı CLI'ları"]
```

- **Kalıcı sohbet ve bellek yönetimi (`local/chat-store.js`):** `reader_chats` ve `reader_chat_messages` SQLite tabloları eklendi (`uid` izolasyonu, tek tek sohbet silme). `buildContextWindow` 28.000 karaktere kadar son turları tam taşır; taşan eski mesajları `compactOverflow` ile özetleyip `summary` alanında saklar.
- **Seri, ders notu ve kütüphane araçları (`local/chat-books.js`, `local/chat-agent.js`):** `analyzeSeries` numaralı ciltleri ve aynı seri ön ekli kitapları gruplar; `auto` kapsamda aktif kitap okuma konumuna kadar, önceki ciltler tam metin, sonraki ciltler spoiler engelli açılır. Kullanıcı kapsamı (`auto`, `series`, `selected`, `library`, `book`) ve spoiler sınırını (`reading` / `full`) seçebilir. `<reader_action>` (`search`, `read`, `toc`) ile bulunan parçalar `[S1]`, `[S2]` kaynaklarıyla yanıtlanır; tıklayınca açık kitapta konuma kayar (`revealCitation`) veya diğer kitabı `?from=chat` ile açar (`reader-core/reader-app.js`).
- **Arayüz, rotalar ve sözleşme:** `local/index.html`, `local/style.css`, `reader-core/reader-chat.js`, `local/script.js`, `local/routes/ai.js`, `local/server.js` ve `docs/agents/contracts.md` güncellendi.

### Doğrulama ve kalan sınırlar

- **Bu oturumda doğrulanan:** `npm --prefix local test` ile **190/190** test geçti (~17,7 sn; `local/chat-agent.test.js` ve `local/server-assets.test.js` VPS `/api/ai/chats/*` kontrolleri dahil). İzole Chromium’da masaüstü (`1280×800`) ve telefon (`360×760`) düzeni, sohbet listesi/kalıcılık, `Sapiens` Peugeot araç araması, kaynak atlama ve satır içi silme doğrulandı.
- **Bu oturumda çalıştırılmayanlar:** `tests/reader.test.cjs`, tam `check` ve gerçek `agy`/CLI model çağrıları çalıştırılmadı.
- **Sıradaki somut adım:** `pi` dalını açıp makinedeki Oh My Pi / Pi harness OAuth altyapısını incelemek, birincil motor olarak Pi’yi (ayrı CLI’ları fallback olarak koruyarak) bağlamak.


## 2026-12-16 16:49 (+03:00) · main (pi birleştirildi) · SE 3355 MVC + React/Vite/Tailwind yeniden yazımı, Pi/QMD/VPS OCR ve `ai:setup`

**Kaldığımız yer** — `pi` dalındaki tüm fazlar (Faz 0–5), belgeler ve çapraz platform `ai:setup` kurulum betiği tamamlanıp doğrulandıktan sonra `main` dalına fast-forward ile alındı (yerelde hazır; henüz `git push` yapılmadı).

### Kullanıcının istekleri ve değişen kararlar

- **VPS OCR ve okuma izolasyonu:** Kullanıcı VPS seçtiğinde ağır OCR dahil tüm düzeylerin VPS’in kendi sırasına girmesi, ev işçisinin yalnız açıkça seçildiğinde devreye girmesi ve OCR çalışırken okuma trafiğinin aksamaması istendi.
- **Baştan sona temiz yeniden yazım (SE 3355 Final Project uyumu):** Karar değişiklikleriyle şişen kod tabanının **SE 3355 Web Programming** kriterlerine göre yeniden düzenlenmesi istendi: arka uçta Express MVC (`routes/`, `controllers/`, `models/`), ön yüzde **React + Vite + Tailwind CSS v4**, tüm arayüz metinlerinin şimdilik Türkçe ama tek sözlükle İngilizceye geçmeye hazır `frontend/src/i18n/tr.js` yapısında tutulması.
- **Tek AI motoru ve bellek güvenliği:** Pi birincil motor oldu; eski yedek CLI sohbet/wiki yolu kaldırıldı (Gemini Pro için yalıtılmış `agy` ACP korundu). QMD hibrit aramada kullanıcı başına ayrı model açmak yerine tek paylaşımlı süreç ve kullanıcı başına koleksiyon, AI/TTS kapasitesinde anında `503` yerine bekleme kuyruğu istendi.
- **Evrensel AI kurulumu (`ai:setup`):** Windows, Linux ve macOS’u otomatik algılayıp Pi paketlerini ve `agy` CLI’sini proje klasörüne (`local/node_modules/` + `local/.tools/`) kuran tek betik eklendi.

### Uygulanan mimari (Local ve VPS ortak)

```mermaid
flowchart TD
    FE["React + Vite + Tailwind v4 · frontend/dist"] --> API["Express MVC · local/src/{routes,controllers,models}"]
    FE --> CORE["reader-core/ · Okuyucu, PDF, EPUB, TTS, Arama, Wiki, Sohbet"]
    API --> DB[("DATA_DIR/reader.db · Merkezi SQLite Şeması")]
    API --> PDF["pdf-pool.js (worker threads)"]
    API --> OCR["text-layer/process.mjs (düşük öncelik, VPS CPU sınırı)"]
    API --> AI["services/ai/ · Pi + agy ACP + Chat/Wiki/Vault"]
    AI --> QMD["vault/qmd-worker.mjs (tek paylaşımlı QMDStore · v_<hash>)"]
```

- **Faz 0–1 (`fc27dee`, `27521e3`):** `reader-text-menu.js` çalışma zamanı hatası, tarayıcıya giden ölü `pdf-graphics.mjs` import’u, `X-Compute-Lease` başlığı, `pdf-epub.js` XHTML `div` hatası, wiki silinince kasa eşitlemesi ve `speech.js` kaynak sızıntısı düzeltildi. Paylaşımlı `qmd-worker.mjs` (`rerank: false`, 4 dk boşta kapanma), bekleme kuyruklu hız sınırlayıcı ve ACP havuz sınırı (`MAX_ACP_SESSIONS=4`) eklendi.
- **Faz 2–3 (`da5455b`, `c587bd0`):** `local/src/` altında MVC katmanları (`config/`, `models/`, `controllers/`, `routes/`, `middleware/`, `services/`, `utils/`) kuruldu; 10 SQLite tablosu `database.js` içinde toplandı; OCR kuyruğu `text_layer_jobs` tablosuna taşındı; `extension/build.mjs` bellek içi ZIP üretimine geçti; AI/Chat/Wiki/Vault katmanı Pi odaklı RESTful MVC’ye indirildi.
- **Faz 4–5 (`b3d9968`, `201c855`, `1df5b5c`):** `text-layer/pipeline.mjs` (`rtl-path.mjs`) ve `document-ocr-worker.py` (`local/ocr/`) modüllere ayrıldı, `pdfjs-runtime.mjs` ile `cMapUrl` birleştirildi, kitap bazlı yazma kilidi ve `@napi-rs/canvas` bellek temizliği eklendi. `frontend/` altında React 19 + Vite 6 + Tailwind v4 + `i18n/tr.js` arayüzü ve `/admin` yönetim paneli derlenip `local/public/` kaldırıldı; `AGENTS.md`, `contracts.md` ve README belgeleri güncellendi.
- **Evrensel AI kurulum betiği (`local/scripts/setup-ai.js`, `local/setup-ai.test.js`, `local/package.json`, `local/README.md`):** `npm --prefix local run ai:setup` Windows/Linux/macOS algılayıp Pi’yi doğrular ve `agy`’yi `--dir` ile Git dışı `local/.tools/` içine kurar.

### Doğrulama, kalan sınırlar ve planlanan sonraki adım

- **Doğrulanan:** `npm --prefix local test` **220/220** geçti (~26,8 sn; `setup-ai.test.js` 5/5 dahil). Önceki Faz 5 tesliminde `npm --prefix frontend run build` (1,83 sn), `^local:` Chromium E2E (**40/40**), `tests/extension.test.cjs` (**10/10**), `document-ocr-worker.test.py` (**6/6**) ve yalıtılmış canlı tarayıcı (masaüstü + `390×844` mobil, `/admin`, `/wiki`, okuyucu) 0 hatayla doğrulandı. Windows’ta canlı `npm --prefix local run ai:setup` ile `local/.tools/agy.exe` (`1.5.32`) kurulumu doğrulandı.
- **Doğrulanmayan:** Tam `vps:` Chromium E2E grubu, gerçek Linux/macOS makinede `ai:setup` ve canlı uzak VPS/CUDA dağıtımı çalıştırılmadı.
- **Planlanan (henüz uygulanmadı):**
  1. **Faz 6 (Bulut eşitleme planı):** Birden fazla `localhost` ve VPS arasında ortak erişim için **Neon PostgreSQL + `pgvector`** (tek sorguda spoiler-güvenli hibrit/vektör arama), **Cloudflare R2** (yerel LRU önbellekli S3 kitap depolama) ve **AES-256-GCM şifreli `ai_credentials`** oturum eşitlemesi planlandı.
  2. **İngilizce dil desteği:** `frontend/src/i18n/en.js` + dil seçici.
  3. **Public repo güvenliği:** Depoyu herkese açık yapmadan önce kimlik bilgilerini denetle ve yenile.

- **Bulut eşitleme planı (`docs/cloud-sync-plan.md`):** VPS’in yerel disk + veritabanını koruyup aynı anda **Neon PostgreSQL (`pgvector`)** ve **Cloudflare R2 / Oracle OCI (S3)** üzerine senkronize etmesi, `localhost` istemcilerin de buradan çekip şifreli AI oturumlarını (`AES-256-GCM`) paylaşması için Faz 6 planı eklendi.

## 2026-12-17 02:09 (+03:00) · main · Yerleşik PDF düzen/metrik düzeltmeleri, QMD sorgu temizliği, OCR `ResizeImgError` ve Atlas/Wiki canlı model geçişi

**Kaldığımız yer** — Yerleşik PDF çıkarımındaki 4 genel kök neden (`NATIVE_LAYOUT_VERSION` 46), QMD hibrit arama `vec` olumsuzlama/yeniden açılış hataları, dikey OCR `RapidOCR ResizeImgError` çökmesi ve eşzamanlı yürütülen kütüphane haritası (Atlas/Wiki) canlı model geçişi + tek-oturum ACP hızlandırması `main` üzerinde tamamlanıp `npm --prefix local test` (**232/232**) ve `npm --prefix frontend run build` ile doğrulandı; `origin/main`’e push ediliyor.

### Kullanıcının istekleri ve kararlar

- **Her kitap için genel PDF yerleşim/font çözümü:** Adobe ClearScan / sentezlenmiş CFF alt-fontlu kitaplarda italiklerin şişip paragraf bölmesi, blok alıntının büyümesi, dipnot üstü yatay çizginin düşmesi, tek sayfa (recto) sağ sayfa numarasının sola yaslanması ve seyrek kapak sayfalarında görsel/başlık sırasının bozulması için kitaba özel istisna yerine genel kural düzeltmeleri istendi.
- **QMD hibrit arama hatasının kök nedeni:** Model ve kasa sağlamken 503 hatası veren sunucu logu incelendi; tireli/satırlı sorguların QMD `structuredSearch` doğrulamasına takıldığı görüldü.
- **Dikey OCR çökmesinin giderilmesi ve laptopa veri taşıma:** Logda görülen `rapidocr ResizeImgError` düzeltildi; kullanıcının mevcut veritabanı ve kütüphane verilerini kendi laptopuna taşıması için gerekli dosya listesi hazırlanıyor.

### Uygulanan değişiklikler (Local ve VPS ortak)

- **Yerleşik PDF düzen, metrik, çizgi ve sağ hizalama (`NATIVE_LAYOUT_VERSION` 46):**
  - [reader-core/pdf-fonts.mjs](reader-core/pdf-fonts.mjs), [reader-core/pdf-layout-core.mjs](reader-core/pdf-layout-core.mjs): OS/2 `sCapHeight` (`0,3–2,0`) ve genişletilmiş `sxHeight` (`0,2–2,0`) okunur; sentezlenmiş/normalize edilmemiş CFF fontlarda paragraf birleştirmeden önce her parça birim-tutarlı kap-yüksekliğine (`capHeight`, `xHeight * capOverX`, `ascent * capOverAsc`) ölçeklenir. Tek sütunda görseller yukarıdan aşağı doğru yerleşir, sağa yaslı bloklar `align: 'right'` alır ve sekme-girintili dipnotlar asılı girintiyle tek paragrafta birleşir.
  - [reader-core/pdf-graphics.mjs](reader-core/pdf-graphics.mjs), [reader-core/pdf-reader.js](reader-core/pdf-reader.js), [reader-core/pdf-layout.css](reader-core/pdf-layout.css), [reader-core/style.css](reader-core/style.css), [local/pdf-epub.js](local/pdf-epub.js), [local/pdf-text.js](local/pdf-text.js): Sıfır yükseklikli çizilmiş yatay çizgilerin kutusu CTM ile kurtarılıp ek render yapmadan `type: 'rule'` (`<hr class="pdf-source-rule" aria-hidden="true">`, EPUB’da `<hr class="source-rule" aria-hidden="true"/>`) olarak çıkarılır; `paginationBlocks` sağ/orta hizalama hesaplar; `positionNativeBlocks` bağımsız görsel ve çizgi içeren tek sütunlu sayfalarda `pdf-source-spacing` ızgarasını etkinleştirir.
- **QMD hibrit arama ve paylaşımlı mağaza (`local/src/utils/text.js`, `local/src/services/ai/vault/qmd-worker.mjs`, `local/src/services/ai/vault/search.service.js`):** `buildQmdQueries` ile `lex` tek satır/dengeli çift tırnakla korunur, `vec` dışlama terimlerini (`-term`, `-"phrase"`) ayıklar (boş kalırsa baştaki tireyi temizler); `findRelatedForBook` kitap/kavram başlıklarındaki tireleri dışlamaya çevirmez; paylaşımlı mağaza yeniden açılışta mevcut koleksiyonları silmemek için DB-only `createStore({ dbPath })` ile açılır.
- **Dikey OCR `ResizeImgError` koruması (`local/document-ocr-worker.py`):** `_concat_cells` boş hücreleri eler, `_read_nfkc` hücre şeritlerini `<= 1600 px` parçalara bölerek okur, `_safe_rec` boş kırpımları eler ve aşırı en-boy oranlı kırpımların kısa kenarını beyazla doldurur.
- **Atlas / Wiki canlı model geçişi, kavram haritası ve tek-oturum ACP (`local/src/routes/ai.routes.js`, `local/src/controllers/ai-wiki.controller.js`, `local/src/models/wiki.model.js`, `local/src/services/ai/coordinator.service.js`, `local/src/services/ai/providers/pi-runtime.service.js`, `local/src/services/ai/providers/acp-provider.service.js`, `local/src/services/ai/wiki/{library,library-agent,overlay,wiki}.service.js`, `reader-core/{reader-wiki,wiki-library,wiki-map}.js`, `frontend/src/{i18n/tr.js,styles/app.css}`):** Çalışan kütüphane haritası işinde `PATCH /api/ai/library/jobs` (`POST /api/ai/library/model`) ile canlı model/sağlayıcı değişimi (`switchLock`), tamamlanan parça notlarını koruyarak devam etme, tek-oturum ACP koşucusu (`singleSession` + otomatik sıkıştırma) ve haritada kavram/wiki düğümü iyileştirmeleri eklendi.
- **Belgeler ve testler:** `docs/agents/contracts.md`, `docs/agents/incident-log.md`, `local/pdf-layout.test.js`, `local/pdf-text.test.js`, `local/library-wiki.test.js`, `local/ai.test.js`, `local/pi-acp.test.js` güncellendi.

### Doğrulama ve kalan sınırlar

- **Doğrulanan:**
  - `npm --prefix local test` — **232/232 geçti** (~24,1 sn; PDF/EPUB, QMD/Atlas, Pi/ACP, hesap/API, TTS, kuyruk ve `reader-core` testlerinin tamamı).
  - `npm --prefix frontend run build` — **1,48 sn**, hatasız derlendi.
  - Gerçek `qmd-worker.mjs` + kopyalanmış `index.sqlite` üzerinde 6 tireli/tırnaklı/çok satırlı sorguda `qmd-hybrid` başarıyla sonuç döndürdü ve kapanış sonrası `store_collections` korundu.
  - `local/.venv-ocr` Python ortamında `py_compile` ve gerçek `rapidocr.utils.process_img.resize_image_within_bounds` ile `12×5400` şeritte `ResizeImgError` üretilip `_read_nfkc` + `_safe_rec` ile sıfır hatayla geçildiği doğrulandı.
  - `tests/reader.test.cjs` üzerinde 9 hedefli Local Chromium PDF E2E vakası ve izole sunucuda 3, 10 ve 13. sayfaların canlı yan-yana tarayıcı incelemesi geçti.
- **Doğrulanmayan:** Tam `npm --prefix local run check`, `vps:` Chromium E2E paketi ve gerçek çok sayfalık dikey OCR modeli çıkarımı bu push’ta koşulmadı.
- **Sıradaki somut adım:** Laptopa kullanıcı verileri aktarıldıktan sonra kurulumu (`npm --prefix local ci`, `npm --prefix frontend ci && npm --prefix frontend run build`, `npm --prefix local run ai:setup`) tamamlayıp canlı açılışı doğrulamak; ardından istenirse blok alıntı sol girintisi ve Faz 6 bulut eşitlemesine geçmek.

## 2026-12-20 16:05 (+03:00) · main · Baskılar arası Atlas kavram eşleştirmesi

**Kullanıcı isteği:** Yerel siteyi açıp aynı eserin İngilizce ve Türkçe baskılarındaki ortak kavramları eksiksiz ilişkilendirmek, harness, ACP ve MCP'nin görevlerini değerlendirmek ve son kodu push etmek.

**Uygulanan (Local/VPS ortak)**

- `local/src/services/ai/wiki/edition-links.service.js` (yeni), `library-agent.service.js`, `library.service.js`: Genel harita sentezindeki kitap çifti başına üç bağ sınırının çevirilerin kavram eşleştirmesini kısıtlaması giderildi. Modelin önerdiği baskı çiftleri ve eski haritalardaki çeviri bağları doğrulandıktan sonra izinli kavram envanterleri karşılaştırılır. Karşılığı eksik notlar için hedef baskının aynı kapsam içindeki metninde terimlerin birlikte geçtiği pasajlar aranır. Yeni not için geçerli kaynak kimliği ve birebir alıntı zorunludur. Değişmeyen çiftler kitap kimlikleriyle korunur. Kayıtlı wiki üzerinden değerlendirilen kitapların metni yeniden okunmaz.
- `reader-core/wiki-library.js`, `reader-core/wiki-map.js`, `frontend/src/components/wiki/WikiWorkspace.jsx`, `frontend/src/styles/app.css`, `frontend/src/i18n/tr.js`: İki baskıdan oluşan kategoride kavramlar eşleşme gruplarıyla iki sütunda gösterilir. Kavram seçimi iki baskıyı ve ilgili notları açar. Baskı içi karşılıklar genel görünümü kalabalıklaştırmaz. Sonradan eklenen notların kitap wikisine geçişi doğru maddeyi bulur. Masaüstü ve dar ekran düzenleri ortak kodda.
- Gerçek iki EPUB'da seçili Pi/Gemini Pro hesabı ACP üzerinden kullanıldı. İlk karşılaştırmada 26 doğrudan eşleşme bulundu. Kaynak metin denetimiyle iki baskıda dörder yeni not üretildi ve 34 eşleşme kaydedildi. 66 görünür kavramın 65'i eşleşti. Türkçe baskının özgün önsözü bağımsız kaldı. Yerel SQLite haritası, ilişkili Atlas wikileri ve Markdown kasası güncellendi. Bu kişisel veriler push kapsamına dahil değildir.
- `docs/agents/contracts.md`, `docs/agents/incident-log.md` ve `local/library-wiki.test.js` yeni davranışa göre güncellendi. Pi harness ve Gemini Pro ACP bağlantısı kullanıldı. MCP, ajanlara araç ve kaynak sunma katmanıdır.

**Doğrulama:** `node --test local/library-wiki.test.js local/reader-wiki.test.js local/pi-acp.test.js local/ai.test.js` 48/48 geçti. `npm --prefix frontend run build` başarılı. Gerçek yerel tarayıcıda iki sütun, 360 px ekran, kavram seçimi ve doğrudan wiki maddesini açma kontrol edildi. İzole VPS modunda 34 bağ sıfır ek model çağrısıyla yüklendi. Hesapsız erişim 401, farklı köken 403 verdi ve farklı hesaba harita dönmedi. `git diff --check` temiz. Yerel sunucu 3000 portunda çalışıyor.

**Doğrulanmayan ve sıradaki adım:** Tam `npm --prefix local run check`, canlı uzak VPS dağıtımı ve başka eserlerin gerçek modelle toplu baskı eşleştirmesi bu teslimde çalıştırılmadı. Harita oluşturma sırasında genel MCP araç erişimi mevcut kodda kapalı. Kullanıcı bu mimariyi sordu. İleride kapsamı sınırlı kitap/kasa araçlarını harita ajanınca çağrılabilir kılmak ayrı geliştirme adımıdır.

## 2026-12-20 19:28 (+03:00) · deploy-fixes · Azure VPS kurulumu ve dağıtım düzeltmeleri

**Kullanıcı isteği:** Reader Buddy'yi Azure'da canlıya almak: Azure CLI ile Ubuntu 24.04 VM kurmak, kodu GitHub anahtarı olmadan `git archive` + SSH ile göndermek, `vps/README.md`'ye göre systemd + nginx + Let's Encrypt kurmak, yedekteki `reader.db`/`uploads`/`vaults` verisini taşımak, `ai:setup`'ı Linux'ta çalıştırmak. Repo değişiklikleri önce kullanıcıya gösterildi; `main`'e push edilmeyecek, yalnız `deploy-fixes` dalı.

**Kurulan (sunucu, repo dışı)**

- Azure for Students; `<kaynak-grubu>` / `<sunucu>`, `<bölge>` (abonelik ilkesi yalnız belirli bölgelere izin veriyor), Standard_B2s (2 vCPU, 4 GB), 64 GB Standard SSD, statik genel IP, NSG 22/80/443. SSH anahtarı repo dışında tutuluyor. Alan adı şimdilik `<sunucu>`.
- Node 24.24.0 `/opt/reader/node` (install-release.sh'in beklediği yol), `reader` sistem kullanıcısı, uygulama `/opt/reader/app` (root sahipli, `extension/` reader), `DATA_DIR=/var/lib/reader`, ayarlar `/etc/reader/reader.env` (0640 root:reader; Firebase/yönetici değerleri `local/.env`'den yazdırılmadan aktarıldı), `reader.service` (systemd, açılışta başlar; gerçek yeniden başlatmayla doğrulandı), 2 GB swap.
- nginx 1.24 TLS proxy → `127.0.0.1:3000`: `Host` korunur, `X-Forwarded-Proto: https`, `/api/ai/` için `proxy_buffering off`/`proxy_cache off`/`no-store`/erişim günlüğü kapalı, HTTP → HTTPS 301. Sertifika certbot webroot, yenilemede nginx reload. nginx 1.24 `http2 on;` yönergesini tanımıyor; `listen 443 ssl http2;` kullanıldı.
- OCR: yalnız Tesseract 5.3.4 + `tessdata_fast` (`TESSERACT_LANGUAGES=eng,tur`). `.venv-ocr` (PyTorch/PP-OCR) kurulmadı: Ekonomik'teki PP-OCR ikinci okuyucusu ve düzen modeli yok, Dengeli/En yüksek kapalı. İsteğe bağlı QMD kurulmadı (npm 11 install-scripts engeli + llama.cpp; kasa araması FTS5). `AI_CONCURRENCY=2` (4 GB RAM), `WORKER_SECRET` boş (ev işçisi kapalı).
- Veri: 516 dosya / 1,12 GB; bayt toplamı ve `reader.db` SHA-256'sı yedekle birebir, `integrity_check` ok, 34 kitap. `book_url` yolları göreli (`/uploads/...`), Windows yolu yok.
- `ai:setup` Linux'ta hatasız: `agy` 1.6.1 `local/.tools/agy`; resmi betiğin "/root/.local/bin" mesajı yanıltıcı, dosya `.tools` içinde ve `reader` kullanıcısı çalıştırabiliyor.

**Repo değişiklikleri (`deploy-fixes`)**

- `.github/workflows/deploy.yml`: sürüm paketinde frontend `npm ci` + `run build`, sonra `frontend/node_modules` silinir. Önceden Actions dağıtımı arayüzsüz sürüm gönderirdi.
- `vps/install-release.sh`: `kept=(local/.venv-ocr local/.tools)` ileri taşınır ve geri almada döner (önceden her dağıtım `agy`'yi silerdi); `frontend/dist/index.html` yoksa çalışan sürüme dokunmadan durur.
- `vps/README.md`, `docs/agents/incident-log.md`: korunanlar, arayüz derlemesi, CRLF kaydı.
- Kök neden (yeni limit): bu Windows klonunda `core.autocrlf=true`; `git archive` LF blob'ları CRLF yazar. İlk kurulum CRLF gitti (Node etkilenmedi); yeni betik `set: pipefail: invalid option name` ile hiçbir şeye dokunmadan durdu. Elle dağıtımda `git -c core.autocrlf=false archive` gerekir; Linux Actions etkilenmez.

**Doğrulama:** Yeni deploy akışı (deploy.yml'deki uzak betiğin aynısı) LF paketle canlıda çalıştı, çıkış 0; `reader.db` `/var/backups/reader/` altına yedeklendi. Sonrasında `agy` aynı dosya ve 1.6.1, sunucuda `vps/server.js` CRLF içermiyor, `reader.service` aktif, kök sayfa 200, giriş ekranı tarayıcıda açıldı, kimliksiz `/api/books` 401, `/api/runtime-config` `{"mode":"vps","personalAI":true,"authEnabled":true,...}`. `bash -n` ve `git diff --check` temiz. Node test suite'i çalıştırılmadı (yalnız dağıtım betikleri/belgeler değişti).

**Doğrulanmayan ve sıradaki adım:** Firebase Console → Authentication → Authorized domains'e `<sunucu>` alan adı kullanıcı tarafından eklenecek; sonra gerçek hesapla giriş ve kişisel yapay zekâ bağlantısı denenecek. GitHub Actions ile dağıtım için `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS` sırları girilmedi; Actions yolu gerçek runner'da denenmedi. Eski dağıtım anahtarının yenilenmesi önerildi. Kalıcı alan adı alınırsa `READER_AI_ORIGIN`, nginx `server_name`, sertifika ve Firebase yetkili alan adı birlikte değiştirilmeli.

## 2026-12-20 20:40 (+03:00) · fix-pdfjs-bytes · Tek adımlı metin katmanında PDF.js arabellek regresyonu

**Kullanıcı isteği:** Azure VPS'te Ekonomik (low) OCR düzeyini gerçek taranmış İngilizce PDF ile `node local/text-layer/cli.mjs` üzerinden denemek; hata çıkarsa kök nedeni bulup düzeltmek, düzeltmeyi PR #3 birleştikten sonraki güncel `main` üstünde ayrı dala alıp PR açmak, canlıya güncel `main` + düzeltmeyle dağıtmak, yerelde `npm --prefix local ci` ile başarısız testi yeniden denemek.

**Bulgu ve kök neden:** 3 sayfalık taranmış İngilizce test PDF'inde (`ocr-tests/azure-low/`, git dışı) OCR okuma bitti ama yazma aşamasında `pdf-lib` "No PDF header found" verdi. PDF.js `getDocument({data})` ArrayBuffer'ı işçisine aktarıp çağıranda boşaltıyor. b3d9968 (16 Aralık) ortak `local/pdfjs-runtime.mjs` Buffer'ı kopyasız görünüm olarak veriyordu; eski `text-layer/common.mjs` kopyalıyordu. Etkilenen yol tek adımlı `createTextLayer`/`cli.mjs` (AGENTS.md'deki test yolu); sitenin kuyruğu (`text-layer/process.mjs`, plan ve yazma ayrı süreçte, dosya yeniden okunur) etkilenmedi.

**Uygulanan (Local/VPS ortak):** `local/pdfjs-runtime.mjs` `pdfDocumentOptions`/`openPdfDocument` varsayılan olarak PDF.js'e kendi kopyasını verir; yalnız baytları bırakan çağıran `{ transfer: true }` der. `local/pdf-text.js` yeni okuduğu dosyada `transfer: true` (önceki kopyasız davranış korunur). `local/pdf-text.test.js` regresyon testi; `docs/agents/incident-log.md` kaydı.

**Doğrulama:** Sunucuda yamalı geçici kopyayla low düzey: çıkış 0, dil `eng` otomatik (eng 96,2 / tur 92,6), 366 kelimenin 365'i birebir (tek hata sayfa numarası `41` → `4]`), 21 doğrulanamayan kelime (PP-OCR ikinci okuyucusu sunucuda yok), 13,9 sn, ~340 MB. Yerelde `npm --prefix local ci` sonrası `msedge-tts` eksiği giderildi; ikinci eksik `frontend/dist` derlendi; `local/pdf-text.test.js` + `pdf-layout.test.js` + `text-layer-jobs.test.js` 70/70. Önceki başarısız uçtan uca test bu regresyonu yakalamıyordu (düzeltmesiz de geçiyor); yeni test düzeltmesiz başarısız. Tam `npm --prefix local run check` çalıştırılmadı.

**Yerel ortam notu:** `npm --prefix local ci` Node 26.13.1'de isteğe bağlı `@tobilu/qmd`'yi kurmadı (`better-sqlite3` `node-gyp rebuild` çıkış 1, npm sessizce atladı). `ci` öncesinde yerelde QMD'nin kurulu olup olmadığı bilinmiyor; QMD hibrit kasa araması yerelde çalışmayabilir (FTS5 varsayılanı etkilenmez). Çözüm Node 24 LTS veya Visual Studio C++ derleme araçları.

**Sıradaki adım:** PR'ın gözden geçirilip birleştirilmesi; canlı VPS dağıtımı bu dalın commit'iyle (güncel `main` + düzeltme) yapıldı, sonucu PR açıklamasında.

## 2026-12-20 20:38 (+03:00) · docs-ocr-setup · VPS'te Dengeli OCR kurulumu, ölçümler ve Linux kurulum tuzakları

**Kullanıcı isteği:** Azure VPS'e Dengeli OCR ortamını (CPU PyTorch) kurmak; `reader.env`'e `OCR_PYTHON`, `OCR_CPU_THREADS=2`, `TEXT_LAYER_BATCH=2` eklemek; swap'ı 4 GB yapmak; aynı 3 sayfalık taranmış İngilizce PDF'le Ekonomik ve Dengeli'yi ölçmek (En yüksek/GLM-OCR denenmeyecek). Ardından iki Linux kurulum tuzağını ve iki ayarın fiili etkisini belgelemek; Dengeli'nin sıfırı "o" okumasının kök nedenini kodu değiştirmeden araştırıp Hüseyin'e iletilecek özet hazırlamak.

**Sunucuda yapılan (repo dışı):** swap 4 GB; `uv` 0.14.0 `/usr/local/bin`; `.venv-ocr` (torch 2.10.0+cpu, transformers 5.17.0, RapidOCR; 1,2 GB) `UV_PYTHON_INSTALL_DIR=/opt/reader/python` ile; `npm --prefix vps run ocr:setup` çalıştırılmadı çünkü son adımı `prepare()` GLM-OCR'ı yükler, kurulum adımları aynı sabit sürümlerle elle yapıldı. `reader.env` yedeklenip üç değişken eklendi, servis yeniden başlatıldı, `/api/runtime-config` değişmedi.

**Ölçüm (sitenin `vpsEnvironment` ortamı: 1 iş parçacığı, nice 10; RSS = Node + Python süreç ağacı):** Ekonomik 18,3 sn/sayfa, 1,84 GB, 366/366, 14 doğrulanamayan; Dengeli 21,6 sn/sayfa, 1,81 GB, 364/366, 2 doğrulanamayan; venv yokken yalnız Tesseract 4,6 sn/sayfa, ~340 MB, 365/366, 21 doğrulanamayan. Swap kullanılmadı. Çıktılar `ocr-tests/azure-low/` (git dışı).

**Belge değişiklikleri (`docs-ocr-setup`):** `vps/README.md` Linux kurulum tuzakları (GLM'i yükleyen `prepare()`, `/root` altına inen `uv` Python'u ve doğru komutlar), `OCR_CPU_THREADS`'in 2 çekirdekte fiilen 1 olması, yeni `TEXT_LAYER_BATCH` satırı (yalnız GLM-OCR). `docs/agents/incident-log.md` iki kayıt ve ölçümler.

**Araştırılan, kod değişmedi (Hüseyin'e iletilecek):** Dengeli `800`→`8oo`, `50,000`→`50,ooo`. Test sayfası Georgia'nın eski stil (x-yüksekliğinde) rakamlarıyla yazılı; PP-OCRv6 small `en` tanıyıcısı bunlarda `0`'ı `o` okuyor (klasik rakamlı Times sayfalarında hata yok). RapidOCR kelime puanı yanlış kelimelerde de 1,0 olduğu için `local/text-layer/scanned.mjs` `DOUBTFUL = 0.9` eşiği bunları yakalamıyor; taranmış sayfada Dengeli'de ikinci okuyucu yok. Aynı sayfanın ikinci okuması `50,0oo` verdi: okuma kararsız. Olası düzeltme: rakam ile rakama benzeyen harfleri (o O l I S B Z) karıştıran kelimeyi doğrulanamayan saymak ve Ekonomik'teki gibi ikinci okuyucuyla (Tesseract) karşılaştırmak; tek vakalık düzeltme veya metni kendiliğinden değiştirme değil.

**Doğrulanmayan ve sıradaki adım:** GLM-OCR'ın bu sunucuda yüklenip yüklenemediği denenmedi. Daha uzun/çok dilli belgelerde ölçüm yapılmadı. Bu dal ve açık PR #4 (`fix-pdfjs-bytes`) `günlük.md`'nin sonuna ayrı kayıt eklediği için ikincisi birleşirken basit bir çakışma çıkabilir (iki kayıt da korunmalı). Önceki kaydın saati (20:40) tahminiydi; gerçek push saati birkaç dakika önceydi.

## 2026-12-20 22:26 (+03:00) · docs-ocr-setup · PR #5 birleştirme çakışması

Kullanıcı uzak depodaki güncel kodun çekilmesini, son PR'ın çakışmasının çözülmesini ve Azure VPS erişiminin kontrol edilmesini istedi. PR #4 `main` dalına birleştikten sonra PR #5 ile `günlük.md` sonundaki iki yeni kayıt çakıştı. Güncel `origin/main` PR dalına birleştirildi, iki devir notu da özgün içerikleriyle korundu. `main` ile PR dalı arasındaki değişiklikler üç belgeyle sınırlı. Belgedeki OCR kurulum dosyaları ve değişkenlerin kod referansları doğrulandı, `git diff --check` temiz. Belge çakışması için Node testleri yeniden çalıştırılmadı.

GitHub depo yönetim yetkisi doğrulandı. Azure VM'ye SSH veya Azure hesabı üzerinden yönetim erişimi bu bilgisayarda doğrulanamadı. Mevcut dağıtım sırlarının tarihleri önceki sunucu dönemine ait ve güncel workflow'un istediği `VPS_KNOWN_HOSTS` tanımlı görünmüyor. Yerel Reader hesabı yerel yönetici listesinde bulunmadı. Canlı sunucu giriş ve yönetim yetkisi denenmedi. Sıradaki adım PR #5'in GitHub'da birleştirilebilir durumunu kontrol etmek ve Azure erişimi için sunucunun güncel alan adı ile yetkili SSH kullanıcısı veya Azure IAM üyeliğini teyit etmek.

## 2026-12-21 15:25 (+03:00) · main · Tek geçişli Wiki/Harita, dinamik Pi/agy model keşfi, serbest görsel iframe düzeltmesi ve A/B bağlam kıyası

**Kaldığımız yer** — Tek geçişli Kitap Wikisi + açık ontoloji Kavram Haritası, spoiler filtresi, minimal MCP sunucusu, sandbox'lı kitap/web araçları, deneysel serbest görsel iframe düzeltmesi, canlı Pi/`agy` model keşfi, `/wiki?library` `Şeritler`/HUD/mobil düzeltmeleri ve `graphify` temizliği `main` dalında birleştirilip push ediliyor.

### Kullanıcının istekleri ve kesinleşen kararlar

- **Tek geçiş + açık ontoloji + dil + spoiler + MCP:** Kitabı tek okumada hem Kitap Wikisi hem Kavram Haritası çıktısıyla işlemek, prompt'ları `local/src/services/ai/wiki/prompts.js` altında toplamak, çıktı dilini seçilebilir yapmak, kurguda okuma ilerlemesine göre spoiler kilidi/sürgüsü sunmak ve minimal çalışan stdio MCP sunucusu eklemek.
- **200K bağlam A/B kararı (`stateless` kazandı):** `HP1 + HP2` tam metin (`925.144` karakter, Türkçe, doğrulanmış `gemini-4-neon-low`) üzerinde **Kol A (`stateless`)** ile **Kol B (`agy.exe` `AGY_CLI_AUTO_COMPACT_OVERRIDE=200000` native auto-compact)** iki izole sunucuda (`3001` ve `3002`) interaktif karşılaştırıldı. Kullanıcı açık ara **Kol A (`stateless`)** sonucunu seçti; `AGY_CLI_AUTO_COMPACT_OVERRIDE` üretim koduna eklenmedi ve `stateless` varsayılan kaldı.
- **Dinamik model keşfi:** Sabit liste yüzünden yeni `Gemini 4 Helium` görünmüyor ve eski `gemini-3.5-flash-lite` listede kalıyordu; modellerin doğrudan `agy acp` ve Pi `ModelRuntime`'dan canlı çekilmesi ve bilinmeyen modelde sessiz düşüş yapılmaması istendi.
- **Daha serbest LLM haritası yönü:** Kullanıcı gelecek adımda LLM'in haritayı daha serbest tasarladığı bir veri modeli/deneyim hedefliyor; şimdilik sabit dış kap + serbest iç ontoloji + deneysel serbest HTML/SVG görsel birlikte çalışıyor.
- **Temizlik:** `.agents/skills/graphify` ve `CLAUDE.md` içindeki `## graphify` bölümü kaldırıldı. `.claude/worktrees/` kopyası ve büyük dosya sadeleştirmesi şimdilik ertelendi.

### Uygulanan değişiklikler (Local ve VPS ortak)

- **Tek geçişli Wiki/Harita, prompt merkezi ve araştırma araçları:** `local/src/services/ai/wiki/{prompts.js,library-agent.service.js,library.service.js,wiki.service.js,overlay.service.js,edition-links.service.js,tools.service.js,source-search.worker.js}`, `local/src/services/ai/chat/{tools.service.js,tools-web.service.js}`, `local/src/services/ai/vault/{obsidian.service.js,search.service.js,qmd-resolve.mjs}`, `local/mcp-server.js`, `docs/intent/*`, `docs/design/*`, `vps/README.md`, `vps/install-release.sh` (opsiyonel `/opt/reader/qmd-runtime` bağlama desteği).
- **Deneysel serbest görsel iframe (`#wiki-visual-frame`) düzeltmesi:**
  - `local/src/services/ai/wiki/library-agent.service.js`: `enforceVisualSandboxHtml` güvenli CSP `<meta>` temizliği (yorum/`<script>`/`<style>` dışındaki), markdown çiti soyma, eksikse `<!DOCTYPE html>` ve temel `height: 100%` / `body > svg:only-child` CSS'i, yalnızca depolama API'leri hata attığında devreye giren bellek içi `Map` shim'i ve `error`/`unhandledrejection` bildirim köprüsü eklendi (`sandbox="allow-scripts"` ve `default-src 'none'` korundu, `allow-same-origin` eklenmedi).
  - `local/src/services/ai/wiki/prompts.js`: `buildVisualMapPrompt` içinde depolama yasağı, SVG çift ölçekleme engeli (tek koordinat modeli), ve `<= 640px` mobil yerleşim kuralı (normal akışta açıklama/gösterge, görünür alanda kırpılmayan zoom düğmeleri) eklendi.
  - `reader-core/wiki-library.js` ve `frontend/src/styles/app.css`: `srcdoc` atanmadan önce `visualWrap` görünür yapılıyor, `event.source === visualFrame.contentWindow` kontrollü hata bildirimi ve `min-height: 440px; color-scheme: dark;` eklendi.
- **Dinamik model keşfi, sessiz fallback ve tek-oturum ACP düzeltmeleri:**
  - `local/src/services/ai/registry.service.js`, `local/src/services/ai/providers/{acp-transport,acp-provider,pi-runtime}.service.js`, `local/src/services/ai/coordinator.service.js`, `local/src/controllers/{ai-accounts,ai-chats,ai-wiki}.controller.js`: `agy acp` canlı `configOptions`/`availableModels` keşfi (`23` model: `gemini-helium-{high,xhigh,medium,low}`, `gemini-4-neon-*`, `gemini-4-hydrogen-*`, `gemini-4-carbon-*`, `claude-opus-5-5-*`, `claude-sonnet-5-5-*`, orchestrator'lar; `gemini-3.5-flash-lite` kaldırıldı ve açık istekte HTTP `400` dönüyor). Ultra/ChatGPT/Claude/Grok Pi `ModelRuntime.getModels()` üzerinden dinamik geliyor (`11`/`16`/`4`). `parseModelVariant` ve `syncModelAndThinking` genelleştirildi.
  - `discoverModels` tekil `modelInFlight` yoklaması kendi `probeController` (`20 sn`) ve `raceWithSignal` ile çağıran iptallerinden ayrıştırıldı.
  - `markLastUserPruned()` (`!nativeCompaction` `summaryLabel` budaması) ve `systemPromptReuseKey()` (`<model>...</model>` bloğu ayrımı) ile `singleSession` ACP oturumunun gereksiz sıfırlanması düzeltildi (gerçek geçmiş değişikliği/compaction sıfırlamaya devam ediyor).
- **Harita UI ve mobil düzeltmeleri:**
  - `reader-core/wiki-map.js`, `frontend/src/styles/app.css`, `frontend/src/components/wiki/WikiWorkspace.jsx`, `frontend/src/i18n/tr.js`, `reader-core/{reader-app,reader-wiki,wiki-filter,wiki-sources}.js`: `.wiki-canvas-hud` `#wiki-pan` dışına (`.wiki-stage-frame`) taşınıp mod değişiminde scroll sıfırlandı; `Şeritler` dikey aralığı ve sütun genişlikleri dinamikleştirildi; `.wiki-body` kaynaklı `overflow-wrap: anywhere` mirası metro başlık ve durak etiketlerinde `overflow-wrap: break-word; word-break: normal; hyphens: none;` ile ezildi (`390px` sol ray `116px`).
  - `library.service.js` içindeki `full` parametresinin sözleşme gereği "Ders notu" (`study: true` → `nonfiction`) işareti olduğu doğrulandı; kurgu için `full: []` bekleniyor.

### A/B ölçüm özeti (`HP1 + HP2`, Türkçe, `gemini-4-neon-low`, üretim kodu dışı scratch deneyi)

| Ölçüt | Kol A (`stateless`) | Kol B (`compact-200k`, `AGY_CLI_AUTO_COMPACT_OVERRIDE=200000`) |
| --- | ---: | ---: |
| Süre / çağrı | `414,0 sn` (`353,9 sn` retry hariç) / `8` | `269,0 sn` / `7` (`1` oturum) |
| Uncached / `cache_read` | `380.299` / `0` | `351.602` / `485.265` |
| Çıktı / düşünme | `57.449` / `19.575` | `35.190` / `10.190` |
| Compaction | `0` | `1` (`step_type: "checkpoint"`, `16,13 sn`, Tur 4: `134.691 → 33.539`) |
| JSON / alıntı | `7/8` (`%87,5`) / `248/249` (`%99,6`) | `7/7` (`%100`) / `188/188` (`%100`) |
| Wiki / kavram / kitap içi / çapraz bağ / tema | **`69` / `76` / `60` / `17` / `4`** | `57` / `57` / `46` / `12` / `3` |

Not: Pi'nin `nativeCompaction` ayarı `agy acp`'de `compactTokenLimit` geçilmediğinde `1.000.000` pencereye karşı `983.616` eşiğinde kalıp tetiklenmiyor ve tetiklense bile `acp-provider.service.js` özet çağrısında oturumu sıfırlayıp özeti `12.000` karakterde kesiyordu.

### Doğrulama ve kalan sınırlar

- **Doğrulanan:**
  - `npm --prefix frontend run build` — geçti (`1,66 sn`, `index-J4-CqfEG.css`, `index-n7SixP7A.js`).
  - `node --test local/library-wiki.test.js local/reader-wiki.test.js local/wiki-unified-pipeline.test.js tests/reader-core/wiki-spoiler-filter.test.mjs` — **47/47 geçti**.
  - `node --test local/ai.test.js local/pi-acp.test.js local/pi-tools.test.js` — **27/27 geçti** (yeni tekil probe iptal izolasyonu testi ve ön-mevcut `pi-acp.test.js:491` dahil).
  - İlk fazda ayrıca `wiki-research-tools.test.js` ve `mcp-server.test.js` dahil **52/52** dar test geçti.
  - Gerçek `HP1–HP3` Türkçe yeni şema taraması (`stateless`, `gemini-4-neon-low`, `9 dk 7 sn`, `15` çağrı → `109` kavram, `71` özgün `kind`, `85` kitap içi + `9` çapraz bağ, `95` wiki maddesi, `4` tema, `1` harita) yerel DB'ye yazıldı ve `integrity_check = ok`.
  - Gerçek Chromium incelemesi: sıfır konsol/CSP hatası; `Şeritler` masaüstü ve `390px` mobilde `0` çakışma ve temiz kelime bölünmesi (`Voldemort'un`); `Serbest ağ` `%151` yakınlaştırmada HUD sağ alt köşede sabit (`12px`); `gemini-helium-low` serbest görsel (`79,1 sn`, `83.218` bayt, `viewBox: null`, masaüstü `883×496`, mobil `330×523`).
- **Doğrulanmayan / kalan sınırlar:**
  - Tam `npm --prefix local run check`, Chromium `tests/reader.test.cjs` ve canlı VPS dağıtımı bu teslimde çalıştırılmadı.
  - `prompts.js` içindeki son `RESPONSIVE LAYOUT` sıkılaştırmasından sonra canlı `agy.exe` ile yeni bir `generateVisual` görseli henüz yeniden üretilmedi.
  - `HP1–HP3` tek harita olduğu için çoklu harita arası atlama (`crossMapButtons`) canlı veride denenemedi.
- **Sıradaki somut adım:** Yeni `RESPONSIVE LAYOUT` prompt'uyla canlı bir serbest görsel üretip mobil görünümü gözle kontrol etmek; ardından LLM'in daha serbest tasarladığı harita veri modeli/deneyimini kararlaştırmak (istenirse eski `.claude/worktrees/` kopyası ve büyük 4 dosyanın sadeleştirilmesi ayrı görev olarak ele alınabilir).

## 2026-12-21 15:27 (+03:00) · main · Azure VPS otomatik CI/CD dağıtımı

**Kullanıcı isteği:** Yerel Azure SSH anahtarıyla (depo dışında) `main` dalına yapılan push'ların GitHub Actions üzerinden Azure VPS'ye otomatik dağıtılması.

**Yapılanlar:**
- SSH erişimi (`<kullanıcı>`, `/opt/reader/node/bin/node` `v24.24.0`, `reader.service` aktif, `/opt/reader/qmd-runtime` ve korunan `.tools`/`.venv-ocr` dizinleri) doğrulandı. (Masaüstündeki anahtar dosyasının Windows izinleri değiştirilmedi; yalnız geçici kopyayla doğrulandı ve silindi.)
- GitHub deposundaki `VPS_HOST`, `VPS_USER`, `VPS_PORT`, `VPS_SSH_KEY` ve yeni `VPS_KNOWN_HOSTS` sırları güncel Azure VPS değerleriyle yenilendi (anahtar içeriği yazdırılmadı ve depoya eklenmedi).
- `.github/workflows/deploy.yml` dosyasına `push: branches: [main]` tetikleyicisi eklendi (`workflow_dispatch` ve `concurrency: deploy-vps` korundu).

**Doğrulama:** Push ile tetiklenen `Deploy Reader VPS` koşusu push sonrasında izlenip sonucu kullanıcıya bildirilecek.

## 2026-12-21 20:22 (+03:00) · main · Wiki, tür belirleme ve konu fihristi

**İstek ve kararlar**

- Wiki ve sohbet araç kurallarını uyumlu hale getir. Eski modüler olmayan üretim yolunu kaldır, kayıtlı sürümleri koru.
- Tür belirlemede başlık, künye ve içindekileri kullan. Gerekirse kısa metin örneği oku. Belirsizlik sürerse kullanıcı seçimiyle yalnız başlığı web’de ara.
- Belirli cilt sorularında katalog ve kitap kaynaklarını öncele. Eksik cildi web’de araştırırken sonraki ciltlerin spoilerlarını koru.
- Fiziksel özellikleri kaynaklı paragrafta göster, aynı paragrafa bağlı yapılandırılmış özellik ve görsel arama ifadesi sakla. Görsel araması henüz çalıştırılmıyor.
- Konu fihristinde sabit başlık kotalarını kaldır. Derslerde ayrıntılı, genel kültürde kısa başlıklar kullan. Kurgu fihriste girmez.

**Uygulama**

- Ortak Local/VPS wiki, sohbet, kitap kataloğu ve fihrist kodları güncellendi. `kind-v2` önbelleği kitap ve metin katmanı değişikliklerini izler. Belirsiz türler yeniden denenebilir.
- `reader-core` kaynak görünümü ve filtreleri görsel özellikleri paragrafla birlikte gösterir veya gizler. Arayüzde web seçeneği ve yeniden araştırma düğmesi eklendi.
- Sözleşmeler ve olay günlüğü güncellendi. Mimari becerinin otomatik çağrısı kullanıcı ayarlarında açıldı ve yeni Codex sürecinde 13 becerinin etkinliği doğrulandı.
- Antigravity CLI üzerinden Gemini ikinci incelemesindeki bulgular ele alındı.

**Doğrulama**

- 103 hedefli test geçti. Frontend derlemesi ve git diff denetimi başarılı.
- Gerçek 10 sayfalık PDF ve EPUB dosyalarıyla tür sırası doğrulandı. Masaüstü ve mobil tarayıcıda seçenekler, yeniden deneme ve kaynak vurguları kontrol edildi.
- Herkese açık bir başlıkla canlı web araması iki sonuç döndürdü. Reader hesabıyla canlı model üretimi, tam check ve canlı dağıtım bu aşamada doğrulanmadı.

**Sıradaki adım** Main push’unun tetiklediği Azure VPS dağıtımını izle ve sonucunu bildir.

## 2026-12-21 21:17 (+03:00) · main · Markdown belgeleri ve iş listesi

- Önceki oturumda belgeler kodla karşılaştırıldı. Güncel iş listesi 	odo.md altında toplandı. Eski OCR, mimari ve kapasite planları tarihsel olarak işaretlendi.
- README, teknik sözleşmeler ve VPS rehberindeki eski yollar ve dağıtım açıklamaları düzeltildi. Kullanım rehberine wiki ve tür araştırması eklendi.
- Kullanıcı isteğiyle ayrı sohbet modları, dil öğrenme, çizgi roman tanıma ve görsel bulma maddeleri güncel iş listesinden kaldırıldı. Kişisel wiki notları ve doğrulama işleri açık kaldı.
- git diff --check ve yerel belge bağlantıları kontrol edildi. Yalnız belge değiştiği için kod testleri çalıştırılmadı.

## 2026-12-21 21:26 (+03:00) · main · Otomatik ders adı (`autoCourse`) gruplaması

**Kullanıcı isteği:** Kurgu dışı ders kitapları ve ders notları için `Ders adı` kutusunun her kitapta boş sorulması yerine LLM'in otomatik gruplaması (genel kültür kitaplarının `Genel kültür` altında kalması), kutunun yalnız isteğe bağlı elle düzeltme olarak durması ve Azure VPS'ye dağıtılması.

**Uygulanan (Local ve VPS ortak):**
- `local/src/services/ai/wiki/prompts.js`: `buildUnifiedChunkPrompt` manuel `course` olmadan da ders kitabı/notu parçalarında detaylı konu başlığı üretir; `buildSynthesisPrompt` ve `buildIncrementalSynthesisPrompt` isteğe bağlı `courses` (`[{"title","books"}]`) alanıyla yalnız gerçek ders/teknik `nonfiction` kitaplarını gruplar (kurgu ve genel okuma kitaplarını dışarıda bırakır, manuel `course` alanını korur).
- `local/src/services/ai/wiki/library-agent.service.js`: `buildRefsAndInventory` içine `kind`/`course`/`autoCourse`/`topics` eklendi; `parseSynthesisCourses` eklendi; `buildTopicIndex` artık `doc.course || doc.autoCourse` önceliğini kullanır.
- `local/src/services/ai/wiki/library.service.js`: sentez çıktısındaki `courses` eşleşmeleri `doc.autoCourse` alanına yazılır (manuel `doc.course` varsa ezilmez).
- `reader-core/wiki-library.js` ve `frontend/src/i18n/tr.js`: `Ders adı` kutusu boş bırakıldığında otomatik modda kalıp `Otomatik: <Ders Adı> (değiştir)` ipucu gösterir.
- `local/library-wiki.test.js`: `autoCourse`, manuel override, `Genel kültür` ve kurgu dışlama testi eklendi.

**Doğrulama:** `npm --prefix frontend run build` (`2,15 sn`), `local/library-wiki.test.js` + `local/wiki-unified-pipeline.test.js` + `local/reader-wiki.test.js` + `tests/reader-core/wiki-spoiler-filter.test.mjs` **57/57** (yeni testle `library-wiki.test.js` **32/32**), `git diff --check` temiz. Canlı `agy` ile `courses` sentez koşusu ve tam `check` çalıştırılmadı.

## 2026-12-21 21:29 (+03:00) · main · Kütüphane tasarımı ve otomatik raf türü

- Kullanıcı, canlı arayüz incelemesinden sonra koyu ve petrol yeşili bir kütüphaneyi önce Local’de görmek istedi. Kaldığı kitap üstte, kapaklar ön planda ve üst çubuk sade olmalıydı. Ardından yüklenen kitap, ders notu ve makalelerin otomatik ayrılmasını ve yanlış türün elle düzeltilebilmesini istedi. Yerel denemeden sonra canlıya geçilmesini istedi.
- Ortak React kütüphanesi ve Wiki üst çubuğu yenilendi (`Navbar.jsx`, `LibraryGrid.jsx`, `styles/library.css`). `reader-core/reader-library-cards.js` son okunan bitmemiş ana kitabı raf sırasından bağımsız gösterir; kapaksız kayıtlar tipografik kapak alır.
- `book-metadata.js`, `frontend/src/services/books.js` ve `books.controller.js` yeni yüklemenin raf türünü aynı kitap kaydına yazar. PDF künyesi yetersizse tarayıcı PDF yer imlerini ve ilk sayfadan kısa bir metin örneğini inceler. Belirsiz belgeler Diğer olur. `BookEditModal.jsx` üzerinden elle yapılan seçim kalıcıdır. Raf türü, Wiki türü ve Atlas'ın otomatik ders adı farklı kullanım amaçlarına sahiptir.
- Local’de masaüstü ve telefon, boş ve dolu raf, kayıtlı PDF konumundan açma ve gerçek yükleme doğrulandı. Dört örnek PDF sırasıyla Kitap, Ders notu, Makale ve Diğer olarak ayrıldı. Elle değiştirilen tür yenileme sonrasında korundu. Dağıtım öncesinde 14 hedefli test geçti, güncel `origin/main` üzerine taşındıktan sonra frontend yeniden derlendi ve diff denetimi temiz çıktı.
- Tam `check` çalıştırılmadı. Sıradaki adım `main` push’uyla tetiklenecek Azure dağıtımını izlemek ve yeni kütüphane ile tür filtresini canlı sitede doğrulamak.

## 2026-12-21 22:15 (+03:00) · main · Harita parça bölünmesini tek dilime yerelleştirme

**Kullanıcı isteği:** Canlı VPS'teki kütüphane haritası üretiminin neden yavaşladığını ve `Harry Potter 4`'ün neden `15` → `31` parçaya bölündüğünü incelemek, sorunu çözmek ve `main` dalına push etmek.

**Bulgular ve karar gerekçesi:**
- Canlı VPS'te (`gemini-helium-medium`, `contextWindow: 1000000`, `maxTokens: 65536`) `HP4` (`581 KB` `.epub`) `200.000` karakterlik dilimlerle başladı. `structured()` iki deneme sonunda `422` döndürünce `review()` dilim boyunu önce `~74.550` (`15` parça), bir kez daha `422` alınca `~37.275` (`31` parça) karaktere düşürdü ve `adaptiveState.limit` üzerinden tüm kalan kitaplara kalıcı olarak taşıdı.
- `"50k token snapshot"` diye bir kod sınırı olmadığı ve yavaşlığın `agy acp` protokolünden değil, bu zincirleme küçülme hatasından + tek sıra çalışmadan kaynaklandığı doğrulandı (`agy acp`, araç köprüsü ve model keşfi nedeniyle korundu).
- Mimari/ürün tartışmasında kullanıcı sıfır kurulum (eklentisiz, tek başına web) kısıtını netleştirdi; ayrıca birebir alıntı yerine paragraf etiketi (`[C5#12]`) fikrini sonraki iyileştirme olarak değerlendirdik (henüz uygulanmadı).

**Uygulanan (Local ve VPS ortak):**
- `local/src/services/ai/wiki/library-agent.service.js`: `isContextLimitError` ayrıldı; `422` (geçersiz JSON / boş yanıt / alıntı doğrulama hatası) ve `504` bölünmesi yalnız başarısız olan dilime yerelleştirildi, kalan parçalar ve sonraki kitapların `adaptiveState` bütçesi küçültülmedi. Gerçek bağlam/boyut taşmasında (`413` / context-length) `adaptiveState` geri çekilmesi korundu. `structured()` iki deneme sonrası `422` atarken kısa neden kodunu (`empty_response` / `invalid_json` / `validation_failed`) `console.warn` ile loglar.
- `local/library-wiki.test.js`: `422`'nin `adaptiveState`'i küçültmediği, `413`'ün küçülttüğü ve `429`'un bölmediği doğrulandı.
- `docs/agents/contracts.md`: adaptif bölünme sözleşmesi güncellendi.

**Doğrulama:** Yerel dal `origin/main` (`5e67864`) üzerine fast-forward güncellendi. `node --test local/library-wiki.test.js local/wiki-unified-pipeline.test.js && git diff --check` → **36/36** geçti. Tam `check` ve yeni düzeltmeyle canlı harita yeniden koşusu bu aşamada çalıştırılmadı.

**Sıradaki adım:** `main` push'unun tetiklediği Azure VPS otomatik dağıtımını izle; dağıtım sonrası sitede **İncelemeye devam et** ile kalan kitapların normal dilim boyutuyla ilerlediğini ve olası `422` varsa neden kodunu `journalctl` üzerinden kontrol et. İstenirse sonraki adımda paragraf etiketi (`[C5#12]`) referansına geçilebilir.

## 2026-12-21 22:24 (+03:00) · main · Paragraf etiketi (`[C1#1]`) alıntı sistemi

**Kullanıcı isteği:** Birebir alıntı (`quote`) kopyalamak yerine paragraf etiketi (`[C5#12]`) sistemine geçilmesi ve `main` dalına push edilmesi (çıktı token'larını ve alıntı kaynaklı `422` hatalarını azaltmak için).

**Uygulanan (Local ve VPS ortak):**
- `local/src/services/ai/wiki/wiki.service.js`: ortak `tagEvidencePassages`, `resolveTaggedCitation` ve `excerptForPassage` yardımcıları eklendi; her bölüm/sayfa metni `[C1#1]`, `[P2#3]` şeklinde etiketlenir (uzun bloklarda ~360 karakterlik cümle sınırları). Model `"quote"` döndürmez; kanonik `source` kimliği (`C1`/`P1`/`B0_P12`), gerçek alıntı özeti (`<= 200` karakter) ve tam spoiler konumu (`pos`) sunucuda gerçek metinden çıkarılır. Uydurma etiketler reddedilir. `visualTraits` yalnız atıf yapılan o paragrafta doğrulanır; uzun paragraf kırpılırken görsel özellik alıntının içinde tutulur. `tools.service.js` (`ls`/`grep`/`read`) etiketsiz orijinal metni okumayı sürdürür.
- `local/src/services/ai/wiki/prompts.js`: `PROMPT_SCHEMA_VERSION` → `v8-passage-tags`. `buildUnifiedChunkPrompt` ve `buildModularWikiPrompt` etiket döndürüp `"quote"` alanını atlayacak şekilde güncellendi (araçtan dönen ham kaynak + birebir `quote` ve `edition-links` yedek doğrulaması korundu).
- `local/src/services/ai/wiki/library-agent.service.js`: `notesFrom`, `themesFrom`, `wikiGroupsFrom`, `topicsFrom` ve `review()` ortak etiket çözümleyicisine bağlandı; `structured()` yeniden deneme ipucu güncellendi.
- `local/wiki-unified-pipeline.test.js`, `local/library-wiki.test.js`, `local/reader-wiki.test.js` ve `docs/agents/contracts.md`: yeni etiket sözleşmesi için test eklendi/güncellendi ve belge yenilendi.

**Doğrulama:** `node --test local/wiki-unified-pipeline.test.js local/library-wiki.test.js local/reader-wiki.test.js tests/reader-core/wiki-spoiler-filter.test.mjs && git diff --check` → **59/59** geçti (`1,42 sn`). Frontend/reader-core dosyalarına dokunulmadı. Tam `check` ve gerçek modelle canlı üretim ölçümü henüz çalıştırılmadı.

**Sıradaki adım:** Azure VPS otomatik dağıtımını izle ve canlı uçları kontrol et. `PROMPT_SCHEMA_VERSION` değiştiği için yeni harita koşusu kitapları daha kısa çıktılı `v8-passage-tags` biçimiyle okuyacak; gerçek `422` ve hız farkını gözlemle.

## 2026-12-22 02:32 (+03:00) · main · Kütüphane, Notlarım, Okunacaklar ve Atlas

Bu devir notu, kullanıcının 21 Aralık 2026 saat 22:44’te (İstanbul) `main` dalına gönderdiği `54702fc` commit’i için sonradan eklendi. Özellikler önce örnek verilerle yerelde denendi. Kullanıcının sonraki push’u VPS otomatik dağıtımını tetikledi.

**İstekler ve uygulama (Local ve VPS ortak)**

- Önceden yüklenen kitap ve belgeler topluca türlerine ayrılabiliyor. `POST /api/books/classify` yalnız tür alanı eksik ana kitapları inceliyor ve önceden atanmış türleri, elle temizlenmiş seçimler dahil, koruyor. Kütüphane araması kitap adı ve dosya adını eşleştiriyor. Kapak ve liste aynı işlemleri kullanıyor, görünüm tercihi cihazda saklanıyor. İlgili kod `library/LibraryGrid.jsx`, `reader-core/reader-library-cards.js`, `reader-core/book-metadata.js` ve `local/src/controllers/books.controller.js` içinde.
- Ders rafı elle oluşturuluyor ve kitap **Kitabı Düzenle** penceresinden rafa atanıyor. **Okunacaklar** üyeliği aynı penceredeki kutuyla eklenip çıkarılıyor. İkisi bağımsız ve hesaba özel. Okunacaklar görünümünde arama, raf ve tür filtreleri birlikte çalışıyor. `PATCH /api/books/:id` gönderilmeyen alanları koruyor. Üyelikler SQLite’ta saklanıyor (`library_shelf_members`, `library_to_read`). İlgili kod `library/BookEditModal.jsx`, `reader-core/reader-book-edit.js`, `local/src/models/library-shelf.model.js` ve `local/src/models/book.model.js` içinde.
- PDF veya EPUB’da bir alıntıya not eklenebiliyor. **Notlarım** (`/notes`) hesabın notlarını kitap ve ders rafına göre süzüyor. Not, alıntının kaydedildiği sürümdeki konumu açıyor ve metni kısa süre vurguluyor. Kitap bazında `/api/books/:id/notes`, toplu görünümde `/api/books/notes` kullanılıyor. İlgili kod `library/LibraryNotes.jsx`, `reader-core/reader-notes.js` ve `local/src/models/book-note.model.js` içinde.
- Atlas açılınca kayıtlı harita önde. **Güncelle**, model, dil ve kaynak ayarlarını açıyor. Kayıt geçmişi haritanın altında ve eski bir kayıt seçildiğinde doğrudan haritasına gidiliyor. İlgili kod `wiki/WikiWorkspace.jsx` ve `reader-core/wiki-library.js` içinde. Sözleşmeler `docs/agents/contracts.md` dosyasında.

**Doğrulama**

- Önizlemelerde masaüstü ve telefon görünümü, raf ve kitap filtreleri, Okunacaklar’a ekleme/çıkarma ve yenileme sonrası kalıcılık, PDF ve EPUB alıntısına dönüş ile Atlas’ta eski/güncel kayıtlar arasında geçiş tarayıcıda doğrulandı. Atlas ve spoiler için 44 hedefli test geçti. Push’tan sonra Okunacaklar, ders rafları ve notlar için üç hedefli API testi yeniden geçti. Frontend derlemesi ve `git diff --check` başarılıydı.
- Push’tan sonra GitHub `main` doğrudan `54702fc` olarak doğrulandı. VPS ana sayfası ve `/notes` HTTP 200 döndü. Canlı arayüz dosyalarında Okunacaklar ve Notlarım bulundu. GitHub Actions koşu durumu ayrı olarak doğrulanamadı. Canlı hesapta veri değiştirilmedi ve tam test paketi çalıştırılmadı.
- Atlas’ta yeni üretimin eski kaydı koruduğu hedefli testte geçti. Yerel önizlemede bağlı sağlayıcı olmadığı için gerçek modelle üretim yapılmadı ve kullanıcı bu denemeyi erteledi.

**Sıradaki adım:** Bu belge güncellemesinin push’undan sonra canlı ana sayfa ve `/notes` erişimini tekrar kontrol et. Atlas üretim denemesi kullanıcı yeniden isterse ele alınacak.

## 2026-12-22 03:07 (+03:00) · main · İçindekilerden son okuma konumuna dönüş

- Kullanıcı, İçindekiler’den başka bir bölüme atladıktan sonra önceki okuma konumuna tek tıkla dönmek istedi. Önce örnek kitaplarla yerelde denendi. Ardından kullanıcı devir notuyla birlikte `main` push’u ve canlı dağıtım istedi.
- Local ve VPS’nin paylaştığı okuyucuda PDF yer işaretleri ve EPUB İçindekiler bağlantıları, mevcut konum geçmişine İçindekiler atlaması olarak yazılıyor. Bu atlama geçmişte durduğu sürece **Son gidilen sayfaya dön** düğmesi görünür kalıyor. Düğme, arada sayfa çevrilse de son atlama öncesindeki kaynak konumuna dönüyor. Art arda atlamalar ters sırada açılıyor. Yalnız normal kitap içi bağlantılar kullanıldığında mevcut 5 saniyelik düğme ve Ayarlar’dan dönüş geçerli. Kitap kapanınca geçmiş temizleniyor.
- Uygulama `reader-core/reader-app.js` ve `reader-core/reader-link-history.js` içinde. Düğme metni `frontend/src/components/reader/ReaderWorkspace.jsx` ve `frontend/src/i18n/tr.js` dosyalarında. Sözleşme ve PDF dönüş doğrulaması `docs/agents/contracts.md` ve `tests/reader.test.cjs` içinde güncellendi.
- Yerel tarayıcıda PDF’de düğme 5 saniyeden sonra hâlâ görünürdü ve dönüş çalıştı. Telefon genişliğinde EPUB’da ikinci bölüme atlama denendi ve dönüşte kaynak metnin konumu başlangıçla eşleşti. Local ve izole VPS modunda İçindekiler dönüşü ve normal bağlantının 5 saniyelik davranışı için dört alt vaka geçti. Frontend derlemesi ve `git diff --check` başarılıydı. Tam test paketi ve canlı hesapta etkileşimli doğrulama çalıştırılmadı.
- Push öncesinde uzak `main` `312f1b2` üzerindeydi ve yeni düğme kodu canlıda görünmüyordu. Sıradaki adım otomatik VPS dağıtımını izleyip yeni arayüz ve ortak okuyucu dosyalarının canlıya ulaştığını kontrol etmek.

## 2026-12-22 03:19 (+03:00) · main · Notlarım’da düzenleme ve silme

- Kullanıcı, **Notlarım** ekranında kitabı açmadan not metnini düzenlemek ve notu silebilmek istedi. Nota normal tıklama alıntının yerine dönmeye devam ediyor. Özellik önce örnek notlarla yerelde denenip ardından kullanıcı onayıyla canlı dağıtıma gönderiliyor.
- Local ve VPS ortak arayüzünde her notta ayrı **Düzenle** ve **Sil** düğmeleri var. Düzenleme yalnız not metnini güncelliyor. Silme onaydan sonra listeden kaldırıyor. Alıntı, kaynak konumu ve oluşturulma zamanı korunuyor. Arayüz `frontend/src/components/library/LibraryNotes.jsx`, `frontend/src/styles/notes.css` ve `reader-core/reader-notes.js` içinde.
- `PATCH` ve `DELETE /api/books/:id/notes/:noteId` kitap erişimini ve notun hesap sahipliğini denetliyor. Güncelleme mevcut SQLite kaydında yalnız `text` alanına yazıyor. Şema değişmedi. API kodu `local/src/routes/books.routes.js`, `local/src/controllers/books.controller.js` ve `local/src/models/book-note.model.js` içinde.
- Masaüstü ve telefon genişliğinde düzenleme, silmeyi iptal etme ve onaylama denendi. Yenileme sonrası düzenlemenin korunduğu ve silinen notun geri gelmediği görüldü. Düzenlenmiş PDF notu 12 sayfalık örnek kitabın 10. sayfasındaki alıntıyı açıp vurguladı. `local/account-api.test.js` içindeki hedefli not testi izole VPS modunda geçti. Frontend derlemesi ve `git diff --check` başarılıydı. Tam test paketi çalıştırılmadı.
- Push öncesi uzak `main` `572d548` üzerindeydi. Sıradaki adım otomatik VPS dağıtımından sonra canlı `/notes` sayfasının yeni arayüz ve okuyucu dosyalarını sunduğunu doğrulamak.

## 2026-12-22 03:30 (+03:00) · main · Karakterle sohbet, tek tip arayüz, hızlı harita, seri turu, raf ve seri düzeni

**Kullanıcı istekleri:** Sohbet penceresinde konuşan kitap karakterleri (SVG/Görsel seçimi kullanıcıda), arayüzü tasarım skilleriyle baştan elden geçirme, istem ve model çağrı mantığını iyileştirme (17 kitap 30 dk sürmüştü), rafı silebilme, "Ders rafı" adı yerine seri görünümü, kapağın tamamından sürükleme ve kendi sıranın kaybolmaması. Sonra: "bağlantıları çıkarmak için 1-2-3 sırayla okuması daha iyi değil miydi" → kitaplar yine aynı anda okunur, serinin notlarını sırayla izleyen ek tur istendi ("Ekle"), ardından kurgu dışı serilere de açılması istendi (site henüz 0.1 bile değil, haritalar yeniden oluşturulabilir). Metinsiz PDF'nin metin sütunu çirkin görünüyordu: "metinli varsa default metinli açılsın, metin yoksa yalnız PDF görünümünde açılsın" ve kitap açılışının hızlanması istendi.

**Uygulanan (Local ve VPS ortak):**
- **Karakterler:** `local/src/services/ai/characters/`, `character.model.js`, `ai-characters.controller.js`, `reader-core/reader-character.js`; tasarım ve plan `docs/superpowers/`. Karakterler wikiden okuma konumuna kadar gelir, ilk seçimde üç kare çizilir, yanıt Edge sesiyle okunur, her karakterin sohbeti ayrıdır. Veritabanı şeması 4 (yeni tablolar + `reader_chats.character_id`, göç otomatik).
- **Spoiler:** karakterin araçları okuma konumunda biter, hatırlatma her soruyla gider. Kitap yardımcısının kuralı değişmedi.
- **Harita/wiki:** `v9-character-voice`; kitaplar ve parçalar aynı anda işlenir (`AI_LIBRARY_CONCURRENCY`, 6 GB altı bellekte 3, üstünde 4). Şema değiştiği için eski kitap notları yeni haritada yeniden okunur.
- **Seri turu:** `series-threads.service.js` + `buildSeriesPrompt`; sentezden sonra her serinin (kurgu, ders kitabı, ders notu) notlarını ve wiki paragraflarını ilk ciltten sona okur, ciltler arası bağ ve hikâye hattı ekler. Çağrı başına 200 bin karakter: tek uzun okuma 11, üç kısa okuma 53–63 yeni bağ buldu. Yarım kalan hattın özeti spoiler görünümünde gizlenir; harita kartlarında ham `[[...]]` işaretleri artık görünmez.
- **Artımlı harita:** yeni kitap eklenince modelin döndürdüğü seri ve temalar öncekilerin yerine geçiyordu; artık eklenir.
- **PDF açılışı:** metni üretilmiş PDF metinli açılır, metinsiz PDF yalnız PDF görünümünde açılır (cihaz ayarı değişmez). `reader-core/pdf-ranges.js`: parçalar yan yana iner, içindekiler ilk sayfayı bekletmez.
- **Kütüphane:** `DELETE /api/books/shelves/:shelfId` ve "Rafı sil", "Raf" adı, "Seri" görünümü, bütün kartı sürükleme, "Geri al" ve "Kendi sırama dön".
- **Arayüz:** tek koyu petrol yeşili palet, Lora/Inter, sadeleşen metinler, telefonda sohbet alanı genişledi.
- Gizli Notlar başlığı `<h1>` olmaktan çıktı (Edge Sesli Okuma oradan başlıyordu).

**Ölçümler (Gemini Helium, test hesabı):** 8 Harry Potter kitabı `low` ile 330 sn, 44 çağrı, aynı anda 4. Aynı 6 parçada `low` ortalama ~27 sn ve ~24 madde, `medium` ~48 sn ve ~36 madde. Eski 17 kitap/30 dk ölçümüyle aynı kitaplar ve makine değildir; canlı sunucuda 3 çağrı birlikte gider. Seri turuyla aynı 8 kitap: 22 → 77 kitaplar arası bağ, 4 → 19 hat, 355 sn ve 46 çağrı (tur ~60–80 sn). Kitap notları hazırken yeniden oluşturma 87 sn, 5 çağrı, 75 bağ, 20 hat. Bağlar okunarak bakıldı: çoğu isabetli, az sayıda zorlama kalıyor. Git el kitabının üç bölümü (kurgu dışı) aynı haritaya eklenince 49 sn, 5 çağrı: 27 bağ, 5 konu hattı, Harry Potter'ın 75 bağı ve 20 hattı korundu, iki seri karışmadı; bazı bağlar aynı kavramın iki kitapta yinelenmesinden ibaret. PDF açılışı (120 ms gecikme, 19,7 MB metinsiz PDF): okuyucu 5,3 → 1,0 sn, ilk sayfa 7,8 → 1,9 sn.

**Doğrulama:** ilgili sunucu ve ortak testler; tarayıcıda masaüstü ve 390 px. `^local:` ve `^vps:` okuyucu testleri, PDF açılışı için `tests/reader-core/pdf-ranges.test.mjs`. Birleştirmeden sonra tam kontrol parçalar hâlinde koşuldu: `npm test` 301/301, okuyucu testleri Local 40/40 ve VPS 40/40, eklenti 10/10, listede olmayan harita/araç testleriyle 22/22; şema 3 → 4 göçü canlı sürümün koduyla açılmış bir veritabanında denendi. Canlı sunucuda harita/çizim çalıştırılmadı; açılış süreleri canlıda değil, yerelde gecikme eklenerek ölçüldü. Claude (Haiku) henüz denenmedi. Spoiler hatırlatması model davranışına da bağlıdır, kesin garanti değildir.

**Birleştirme:** kullanıcı "Canlıya al" dedi. Uzaktaki üç commit (Notlarım’da düzenleme/silme, İçindekiler’den dönüş) korunarak üstüne kondu; Notlarım başlığı `<h1>` olmadan odaklanabilir kaldı.

**Canlı (03:29):** `6888c82` dağıtımı başarılı. Ana sayfa ve `/notes` 200, girişsiz `/api/books` 401; `pdf-ranges.js`, `reader-character.js` ve `reader-app.js` depodakiyle aynı. Servis yeniden başlamadan çalışıyor, günlüğünde hata yok, veritabanı şema 4 ve `quick_check` ok. Girişli ekranlar (karakter, harita, PDF açılış süresi) canlıda denenmedi.

**Sıradaki adım:** kullanıcı Claude hesabını bağlayınca aynı kitaplarla Haiku'yu dene.

## 2026-12-22 04:19 (+03:00) · main · Rehber ve üst çubuk kısayolları

- Kullanıcı **Yapay zekâ** ve **Eklenti** kısayollarını **Kitap ekle** düğmesinin sağına istedi. Hesap menüsünün görünür kalması talebi üzerine oturumsuz yerel önizlemede durum metni eklendi. Giriş yapılmış oturumda **Çıkış** Hesap menüsündedir. Kısayollar dar ekranlarda simgeye dönüşür.
- **Rehber** dört başlık ve doğrudan bağlantı içerir. **Kütüphaneyi düzenle** kütüphaneye, **Alıntıya not ekle** Notlarım’a, **Okuduğun yere dön** varsa devam edilen ana kitaba, **Atlas’ı kullan** kütüphane haritasına gider. Devam edilen kitap yoksa kütüphane açılır. Atlas kapalıysa rehber durumu gösterir.
- Uygulama Local ve VPS ortak. `frontend/src/components/layout/{Navbar,GuideDialog}.jsx`, `frontend/src/i18n/tr.js`, `frontend/src/styles/library.css`, `reader-core/reader-app.js` ve `reader-core/reader-chat.js` değişti. Kitap açılırken geri dönüldüğünde yükleme perdesinin üst çubuğu kapattığı bir durum gözlendi ve kitap oturumu iptal edilirken perde kapatıldı.
- Uzak `main` iki commit ilerideydi. `cb038b7` üzerine taşıma sırasında güncel raf ve sıralama sözleşmeleri korundu. Birleştirilmiş sürümde dört Rehber bağlantısı, hızlı geri dönüş, Hesap menüsü ve iki kısayol örnek veriyle tarayıcıda doğrulandı. Telefon görünümü ve örnek hesapla çıkış, ilk yerel önizlemede denendi. Frontend derlemesi, diff denetimi ve raf, Okunacaklar, notlar için üç hedefli API testi geçti. Tam test paketi çalıştırılmadı.
- Sıradaki adım `main` push’undan sonra otomatik VPS dağıtımını izlemek, canlı arayüz dosyaları ile okuyucu yönlendirmesinin yayınlandığını kontrol etmek.

## 2026-12-22 05:15 (+03:00) · main · Harita: tek okuma, hiçbir yanıt boşa gitmez, seride cilt sırası (push: aynı gün 17:45 kaydıyla)

**Kullanıcı istekleri ve kararları:**
- Seri olduğu anlaşılan kitaplar her turda birer birer, sırayla okunsun. Kart türleri için istemde hazır örnek verilmesin. Testler kısa tutulsun.
- Canlıda GPT-6 Luna ile harita çok yavaştı: "biz bu işi neden beceremiyoruz, düzeltelim artık".
- Wiki ile harita **tek yanıtta** yazılsın, kitap bir kez okunsun; kart sayısı düşebilir. (Ajan wikiyi sormadan ayırmıştı, kullanıcı geri aldırdı: karar değiştiren işlerde önce konuşulacak.)
- Bozuk yanıt reddedilmesin, hiçbir token boşa gitmesin. Modele "şunu düzelt" densin; kitap metnini yeniden göndermek yerine model gereken yeri grep ile arasın.
- Parça başına sohbet seçildi: sohbet yanıt tamamlanana kadar açık kalır. Tek uzun oturum (Pi bağlam özetleme) seçenek olarak duruyor, varsayılan değil.

**Bulunan nedenler:**
- Yanıtın %75'i wiki maddeleriydi (kart %15, bağ %10); süreyi okuma değil yazma belirliyor.
- Luna işinde 12 dakikada 36 çağrıdan 14 parça çıktı, günlükte tekrar eden `invalid_json` var. Tek bozuk tırnak bütün yanıtı attırıyordu; yeniden sorma yeni sohbette bütün metinle yapılıyordu (soru yanıtın yaklaşık 10 katı uzunlukta).
- Uzun metinli kart/paragraf ve aynı adlı ikinci madde sessizce siliniyordu.
- Gemini kota uyarısını normal yanıt gibi döndürüyor; uygulama bunu bozuk JSON sanıp parçaları bölüyordu.

**Uygulanan (Local ve VPS ortak):**
- `buildUnifiedChunkPrompt`: önce harita, sonra wiki; hazır tür/bağ örnekleri yok. O anki cildin parçaları yan yana, serinin ciltleri sırayla okunur (`series-order.service.js`); sonraki cilt öncekilerin kartlarını alır.
- `weave`: parçalar arası bağlar, tekrar eden kartlar, farklı adla yazılmış aynı wiki maddeleri ve gruplar.
- `readJsonObject`, `structured`, `buildRepairPrompt`, `converse`/`followUp`: ayrıntı `docs/agents/contracts.md`, "Gelen yanıt boşa gitmez".
- `PROMPT_SCHEMA_VERSION` artırılmadı: bitmiş kitaplar ve wikiler yeniden okunmaz. Yarım kalmış kitapların eski parçaları istem değiştiği için yeniden okunur.
- Parça boyutu 200K bağlamda 120 bin, 272K'da 160 bin karakter (önce 90 / 100 bin).
- Kota uyarısı 429 olur, işi hemen durdurur ve açılma süresini söyler.

**Ölçüm (Gemini Helium low, Harry Potter 1–3, her biri tek koşu, aynı anda 4 çağrı):**

| Yol | Süre | Kart | Kitap içi bağ | Kitaplar arası bağ |
| --- | --- | --- | --- | --- |
| Eski (wiki + harita, ciltler yan yana) | 162 sn | 101 | 64 | 23 |
| Wiki + harita, tamamen sıralı | 283 sn | 110 | 55 | 23 |
| Yalnız harita, ciltler yan yana | 95 sn | 188 | 124 | 27 |
| Yalnız harita, tamamen sıralı | 212 sn | 184 | 96 | 28 |
| Yalnız harita, cilt sırası, parçalar yan yana (geri alındı) | 117 sn | 191 | 144 | 27 |

**Gerçek model denemesi (GPT-6 Luna, aynı 3 kitap, yerel, kullanıcının ChatGPT hesabı):**
- İlk deneme durduruldu: 1. kitaptan 4 wiki maddesi çıktı. Luna maddeleri yazmıştı; bir grubu kapatmadan sonrakileri içine koyduğu için uygulama atlıyordu. Ayrıntı `incident-log.md`. Girdiler artık durduğu yere değil türüne göre yerleşir (`groupsByShape`, `listsIn`), fazladan ayracın arkası okunur, eksik tırnak bir maddenin paragrafını öncekine taşıyamaz.
- Düzeltmeden sonra: 649 sn, 18 çağrı, 223 kart, 199 kitap içi bağ, 9 kitaplar arası bağ, 223 wiki maddesi (74 kişi), 608 paragrafın hepsi kaynaklı, yarım kalan parça yok. Okuma süreleri 202 / 176 / 123 sn, sonda bağlama ve sentez 148 sn.
- Bilinen kusur: 1. kitapta Hagrid'i anlatan 3 paragraf Harry Potter maddesinde. Ham yanıt saklanmadığı için nedeni kesin değil; modelin madde başlığını atlamış olması olası.
- Süreyi yazma belirliyor (~187 harf/sn, yanıtın %55–77'si wiki). Düşünme seviyesini düşürmek hızı artırmıyor, yanıtı kısaltıp JSON'u bozuyor; "orta" bırakıldı.
- ChatGPT, Claude ve Grok için aynı anda 6 çağrı (Gemini 3–4 kaldı). `npm test` listesine `wiki-unified-pipeline` ve `wiki-research-tools` eklendi.

**Doğrulama:** ortak testler 316/316. Modelsiz uçtan uca deneme, 3 gerçek kitap, sahte modelin 12 yanıtından 7'si bozuk, 1'i yarım: 12 parçanın metni birer kez gönderildi (1,7 milyon karakter), 12 onarım sorusu toplam 25 bin karakter tuttu, onarılan kartlar kitapta doğrulandı. Eski sürümle bitmiş 3 kitap hiç model çağrısı olmadan korundu. Tam `check`, okuyucu testleri koşulmadı; harita ekranına yerelde bakıldı. Claude ve Gemini ile yeni yol denenmedi.

**Sıradaki adım:** kullanıcı onaylarsa push/dağıtım. Kitabı 6 küçük parçaya bölerek hızlandırma önerildi, karar bekliyor. Haiku denenmedi.

## 2026-12-22 08:05 (+03:00) · main · Fandom gibi wiki sayfaları, görsel, kavram haritası, temiz olay hatları (push: aynı gün 17:45 kaydıyla)

**Kullanıcı istekleri ve kararları:**
- Wiki, Fandom sayfaları gibi olsun: bütünlüklü yazı, saç/göz rengi gibi bilgiler, `Görsel ekle` ile tasvirden çizilen karakter, yaratık veya şehir, sohbette role girebilmek için kişilik. Harita ve wiki felsefe, tarih, fantastik ve ders kitaplarında da çalışsın.
- "Sabaha düzgün bir sonuç görmek istiyorum": gece boyunca yalnız bu bilgisayarda yapıldı. Canlıya alma ayrıca onay bekliyor.
- Denemeler kullanıcının ChatGPT hesabıyla, ucuz model GPT-6 Luna ile yapılacak; harcanan kota söylenecek.

**Bulunan nedenler:**
- Okuma adımı kısa notlar topluyordu; notların yan yana durması sayfa etmiyor. Aynı Luna, bir kişinin geçtiği yerler önüne konunca Fandom'a yakın bir sayfa yazabiliyor.
- Luna uzun JSON'u bozuyor, satır başı etiketleriyle (`@lead`, `@fact` …) sorunsuz yazıyor.
- Bölüm adları EPUB dosya sırasından geliyordu ("Bölüm 23", kitap 17 bölüm), okuma sürgüsü yanlış yere düşüyordu.
- Kütüphane haritası ilgisiz kitapları bağlıyordu; ciltler arası bağların yarısı "aynı kişi yine var" düzeyindeydi. Ayrıntı ve ölçüm tablosu `incident-log.md`.

**Uygulanan (Local ve VPS ortak):**
- Sayfa yazma ayrı bir arka plan adımı: `page-writer.service.js`, `wiki-pages.service.js`, `ai-wiki-pages.controller.js`, `wiki-page.model.js` (şema 5). Harita bitince kendiliğinden başlar (ek kota harcar), durdurulabilir; önceden okunmuş kitapta `Sayfaları yaz`.
- `Görsel ekle`: ChatGPT resim aracı veya Gemini Pro; yalnız okunan yere kadarki tasvirden.
- Sohbet kişiliği, sözleri ve başından geçenleri yazılmış sayfadan alır; wiki sayfasında `Sohbet et`.
- Kavram haritası `wiki-concept-map.js`: kitap veya seçilen madde ortada, bağlar adıyla.
- Kütüphane haritası: ilgisiz kitaplar bağsız kalabilir (`LINK_RULE`), serinin ciltleri tek haritada (`computeContextMaps`), ciltler arası bağ yalnız sıralı seri turundan gelir (`inOneSeries`). Seri turu araçsız sorar, her bağ iki pasajın ortak şeyini adlandırarak başlar, sonra bir kez kaçırılanlar sorulur (`SERIES_MORE_PROMPT`). Boş ilk yanıt aynı sohbette yinelenir (`EMPTY_PROMPT`).
- Spoiler korumalı haritada olay hattının adı da sızdırıyordu ("Peter Pettigrew ve Potter ailesine ihanet", okur ilk kitabın %57'sindeyken). Sonuna kadar okunmamış hat artık ilk adımının adıyla anılır.

**Gerçek model denemesi (GPT-6 Luna, 5 kitap: Harry Potter 1–3, *Simülakrlar ve Simülasyon*, işletim sistemi dersi *Processes*):** 291 sayfa yazıldı (69 / 67 / 87 / 41 / 27), hepsinin girişi ve bilgi kutusu var. En büyük tek sayfa işi 58 çağrı, 361 bin token girdi, 61 bin çıktı. Bir romanın sayfaları 5 saatlik kotanın yaklaşık %1–1,4'ü, bir çizim %1'inden az. 4 görsel çizildi. Kütüphane haritasının son koşusu: 20 bağ, 8 adlı olay hattı, ilgisiz kitaplar arasında bağ yok; gözle bakınca ciltler arası bağların 4–5'i hâlâ zayıf.
- **Ajan hatası:** `Sayfaları yaz` bir kez Luna yerine listenin ilk modeline (GPT-6.2 Sol) gitti: 14 çağrı, 118 bin girdi, 43 bin çıktı, 5 saatlik kotanın yaklaşık 10 puanı, haftalığın 2 puanı. Durduruldu; sayfayı artık kitabı okuyan model yazar (`writerOf`).

**Birleştirme:** uzak `main`deki `446fa8c` (Rehber ve üst çubuk kısayolları) yerelde altına alındı. Çakışma yalnız bu dosyadaydı, iki kayıt da duruyor. Üst çubuk, Rehber penceresi ve sohbet paneli wiki sayfasında birlikte görüldü.

**Doğrulama:** birleşik kodda ortak testler 336/336, okuyucunun tarayıcı testleri `^local:` 40/40 ve `^vps:` 40/40 (ikisi yan yana 1 dk 40 sn). Gerçek tarayıcıda (1440 ve 375 px) sayfa, kavram haritası, kütüphane haritası, görsel ve karakterle sohbet görüldü. Koşulmayan: tam `check`, yeni wiki ekranları tarayıcıda VPS modunda; sayfa yazımı Gemini ve Claude ile denenmedi. **Tarih kitabı denenmedi:** *Sapiens* yerel deneme kütüphanesine (`ocr-tests/luna-data`) eklendi ama okutulmadı; `Haritayı güncelle` ile başlar.

**Son düzeltme (testlerden sonra, yalnız CSS):** dar sayfada resim bilgilerin yanında durur, yazı ilk ekranda başlar; kavram haritasının dar kartında küçük resim gizlenir. 1440, 1110 ve 375 px'te gözle bakıldı.

**Bilinen sınırlar:** ChatGPT tanınmış kitapların bazı çizimlerini reddediyor, yeniden denemek çoğu kez yetiyor. Yakın adlı maddeler ayrı kalabiliyor ("Simülakr", "Simülakrlar"). Luna'nın ciltler arası bağ sayısı koşudan koşuya değişiyor.

**Sıradaki adım:** *Sapiens* ile tarih denemesi; kullanıcı bakıp onaylarsa push/dağıtım. Sonra: ciltlerin sayfalarını görüntülerken birleştirme, sohbette sayfanın görselini kullanma, Haiku denemesi.

## 2026-12-22 16:45 (+03:00) · feature/i18n-en · Türkçe/İngilizce dil seçimi, 1. aşama

**Kullanıcı isteği:** Arayüzün tamamı ve yapay zekânın cevap dili Türkçe/İngilizce seçilebilsin. Sunucunun ekranda görünen mesajları dahil, tarayıcı eklentisi Türkçe kalacak. Sıra: (1) altyapı ve yapay zekâ dili, (2) kütüphane ve giriş, (3) sohbet ve karakter, (4) wiki ve harita, ardından ekran görüntülü ara rapor, (5) React’ta sözlüğe girmemiş metinler, (6) sunucu mesajları, (7) kalan `reader-core` dosyaları. Her aşama sonunda yalnız bu dal push edilecek; `main`’e push ve PR birleştirme yok.

**Uygulanan (Local ve VPS ortak):**
- `frontend/src/i18n/en.js` eklendi, `index.js` ortak dil motoru oldu. React ile `reader-core` aynı dosyaları `/frontend/src/i18n/` adresinden okur, ikinci kopya yok. Sözleşme `docs/agents/contracts.md` → “Arayüz dili”.
- Üst çubukta ve giriş ekranında **TR | EN**. Seçim cihaz çerezinde (`language`), sayfa yenilenmeden uygulanır, `<html lang>` güncellenir. Çerez yoksa Türkçe.
- Sohbet ve karakter sohbeti seçilen dilde yanıt verir (`prompts.service.js`). Yeni wiki ve haritanın çıktı dili arayüz diliyle başlar; kayıtlı harita kendi dilinde güncellenir. Baskı karşılaştırmasındaki sabit “Türkçe” talimatı çıktı diline bağlandı.
- Eklenti paketi sözlüğü de içerir, dili Türkçe.

**Doğrulama:** `i18n`, `reader-device`, `locale`, `ai`, `chat-agent`, `server-assets`, `characters`, `library-wiki`, `wiki-unified-pipeline` ve eklenti testleri geçti (95/95). Tarayıcıda boş kütüphanede dil değişimi, yenileme sonrası hatırlama ve 375 px görünüm denendi. Gerçek modelle İngilizce yanıt henüz denenmedi; tam `check` çalıştırılmadı.

**Sıradaki adım:** `reader-app.js`, `reader-auth.js` ve `reader-library-cards.js` metinlerini sözlüğe taşımak.

## 2026-12-22 17:20 (+03:00) · feature/i18n-en · Dil seçimi, 2. ve 3. aşama

**Kullanıcı isteği (sıra değişti):** Wiki dosyalarında başka bir geliştiricinin push edilmemiş değişiklikleri var. “Wiki ve harita” adımı en sona alındı; o adımdan önce `git pull` yapılacak ve kullanıcıya sorulacak. O zamana kadar `reader-wiki.js`, `wiki-library.js`, `wiki-map.js` metinlerine dokunulmayacak. Not: 1. aşamada bu dosyalardan ilk ikisine ve `edition-links.service.js` dosyasına çıktı dili için birkaç satır girdi.

**Uygulanan:** `reader-device.js`, `reader-auth.js`, `reader-library-cards.js`, `upload-queue.js`, `reader-app.js`, `reader-character.js` ve `reader-chat.js` metinleri sözlükte (her dosya ayrı commit). Açık kitap, sayfa göstergesi, kütüphane kartları, giriş formu ve sohbet paneli dil değişince yenilenmeden güncellenir. Cihaz adının türü (“Telefon”, “Bilgisayar”) gösterilirken çevrilir. Karakterin sesi arayüz dilinden seçilir (Türkçe Emel/Ahmet, İngilizce Aria/Guy); kaydedilmiş ses o dili konuşmuyorsa varsayılan kullanılır, kayıt değişmez.

**Doğrulama:** `reader-core` testleri 64/64, `reader.test.cjs` Local vakalarının tamamı geçti (sohbet/karakter değişikliğinden önce), karakter testleri geçti. Tarayıcıda örnek kitaplarla kütüphane, hesaplar, sohbet ve karakter ekranı İngilizce modda görüldü; bağlı hesap olmadığı için sohbet sekmesi tarayıcıda taklit hesap yanıtıyla açıldı, model çağrılmadı. Giriş ekranı henüz görülmedi.

**Sıradaki adım:** React’ta sözlük dışında kalan metinler, sonra sunucu mesajları ve kalan `reader-core` dosyaları.

## 2026-12-22 17:12 (+03:00) · feature/i18n-en · Dil seçimi, React, sunucu mesajları ve kalan okuyucu dosyaları

**Uygulanan (Local ve VPS ortak):**
- React’ta sözlük dışında kalan metinler (eklenti penceresi, sohbet çekmecesi, ayarlar, yönetim), `reader-text-menu.js`, `pdfTextPanel.js` ve `text-layer-meta.mjs` sözlükte.
- Sunucunun ekranda görünen hata ve durum iletileri `server.*` anahtarlarında; yanıt, isteğin dilinde verilir. Dosya yüklemede dil bilgisi form okunurken kayboluyordu, `books.routes.js` içinde bağlandı. Boş sohbet veritabanında “Yeni sohbet” adıyla durur, ekranda seçilen dilde görünür.
- Kalan `reader-core` dosyaları (arama, sesli okuma, PDF görünümü, notlar, kitap düzenleme) sözlükte, açık kitapta dil değişince güncellenir.

**Bilerek Türkçe kalanlar:** sunucu günlükleri, modele giden talimatlar, `reader-core/layout-bundle.js` (içeriği düzen önbelleğinin sürümü; değişirse bütün kitapların paketi yeniden üretilir), PDF görsellerinin `alt` metni, tarayıcı eklentisi. Wiki dosyalarına dokunulmadı.

**Doğrulama:** Sunucu testleri 159/159, `reader-core` 64/64, eklenti 10/10, ses 8/8, düzen kuyruğu ve PDF/EPUB testleri geçti. `reader.test.cjs` Local koşusunda yalnız kitapta arama vakası kaldı (`live` ad çakışması); düzeltildi, o vaka yeniden koşulup geçti. Tarayıcıda kütüphane, Metin menüsü, giriş ekranı, PDF ve EPUB okuma, arama, eklenti penceresi ve yönetim sayfası İngilizce görüldü; açık PDF’te TR/EN geçişi denendi. Gerçek modelle İngilizce cevap ve yönetici hesabıyla yönetim paneli denenmedi. Tam `check` koşulmadı.

**Sıradaki adım:** `git pull`, sonra wiki ve harita adımı için kullanıcı onayı.

## 2026-12-22 17:45 (+03:00) · main · Serinin ortak wikisi, 7 ciltlik demo, dil seçeneğiyle birleştirme

**Kullanıcı istekleri ve kararları:**
- Serinin ciltleri için tek wiki; her cilt wikinin bir maddesi olsun ("Harry Potter ve Felsefe Taşı (J. K. Rowling, 1997)", giriş ve başlıklı özet).
- Demo: 7 kitabın wikisi baştan hazır olacak, okur "3 kitap okudum" deyince yalnız o kadarını görecek, gezerken yapay zekâ çalışmayacak. Küçük sızıntı sorun değil, ama plan bunu gözetsin.
- Üç yol konuşuldu; seçilen: **her kitabı ayrı yazdırıp ekranda birleştirmek**. Bir kez çalışır, okunmamış kitap karışmaz, seriye yeni kitap eklenince yalnız o okunur (başka model seçilebilir).
- Yeni pencere açılmadı, var olan wiki çubuğu genişletildi. "En sonda pushla" onayı bu iş içindir. Hazır wikinin canlıya veya kullanıcının kendi kütüphanesine kopyalanması **ayrıca sorulacak**.

**Uygulanan (Local ve VPS ortak):**
- `series-wiki.service.js`: `/wiki` listesinde seri tek satır (`series:<ilk cilt>`), kaydı yok, istek anında cilt wikilerinden kurulur. `wiki-filter.js` → `composeSeriesPage`, `joinPages`.
- Çubukta `Bitirdiğin son kitap` K1–K7. İşaret (`finishedAt`, `PUT /api/books/finished`) okuma konumuna dokunmaz; wiki, kütüphane haritası, karakterle sohbet ve sohbetin kitap erişimi aynı işareti okur. Sonraki ciltlerden tarayıcıya yalnız cilt adı ve toplam madde sayısı gider.
- Cildin kendi sayfası (`#book`) tek çağrıyla yazılır. Sayfa yazarken önceki cildin girişi ve kutusu verilir, eski hikâye verilmez.
- Aynı kişinin ciltlerde ayrı madde olması, sayfada "[before]" yazması ve iki kez duran bölümler genel kuralla çözüldü (`entryTitles`, `continued`, `withNumbers`, `saidOnce`; nedenleri `incident-log.md`).

**Demo verisi (`ocr-tests/luna-data`, git dışı, bu depoda yok):** Harry Potter 1–7, 502 madde, 741 sayfa, 7 kitap sayfası. GPT-6 Luna, 449 çağrı, 3,26 milyon token girdi, 0,5 milyon çıktı. Elle düzeltilenler: 44 madde eşlemesi ("Elder Wand" / "Mürver Asa" gibi), 15 başlık, yazar adının yazımı, 5. kitabın Türkçe adı, 4. kitabın yılı, 3 giriş cümlesi. Yani demo verisi, kodun kendi başına ürettiğinden biraz daha temizdir.

**Birleştirme:** uzak `main`deki 42 commit (Türkçe/İngilizce arayüz) işimin üstüne alındı. 11 dosyada çakışma vardı; iki tarafın davranışı da duruyor. Ortak dosyalara eklediğim metinler `tr.js` ve `en.js` içinde. **Wiki dosyaları artık `main`de, çeviri adımı başlayabilir:** `reader-wiki.js`, `wiki-library.js`, `wiki-map.js` ve yeni `wiki-page.js`, `wiki-work.js`, `wiki-concept-map.js`; sunucuda `ai-wiki.controller.js`, `ai-wiki-pages.controller.js`, `services/ai/wiki/`. Bu dosyaların metinleri şimdilik yalnız Türkçe, İngilizce arayüzde wiki ekranı karışık görünür.

**Doğrulama:** birleşik kodda ortak testler 355/355, okuyucunun tarayıcı testleri `^local:` 40/40 ve `^vps:` 40/40, eklenti 10/10 (`check`in bütün parçaları, yan yana koşuldu). Şema 4 → 5 göçü, canlıdaki sürümün koduyla açılmış bir veritabanında denendi. Gerçek tarayıcıda 1440, 1110 ve 375 px: hiç okumamış okurda 0 / 502 konu, 3 kitapla 184, 7 kitapla hepsi; kitap düğmesi 0,1–0,5 sn, sürgü adımı yaklaşık 20 ms, yatay taşma yok; 3 kitap okunmuşken sonraki ciltlerden cilt adları dışında ad çıkmadı; gezerken model çağrısı 0. Karakterle sohbete geçiş ve İngilizce arayüz birleşik kodda görüldü.

**Doğrulanmayan:** sayfa yazımı Gemini ve Claude ile, tarih kitabı (*Sapiens*), wiki ekranları tarayıcıda VPS modunda (yapay zekâ orada HTTPS adresi ister).

**Bilinen sınır:** okuma bir ciltte baş kişiyi atlayabiliyor. Voldemort 2, 3, 6 ve 7. ciltte, McGonagall 2, 3, 4, 6 ve 7'de, Snape 2'de, Bellatrix ve Tonks 7'de ayrı madde değil; seri sayfaları son bulundukları ciltte kalıyor.

**Sıradaki adım:** kullanıcı isterse eksik baş kişileri tamamlamak ve hazır wikiyi canlıya ya da kendi kütüphanesine kopyalamak (kitap kimlikleri yerel kütüphanesiyle aynı).

**Canlı (17:47):** `8fce88c` dağıtımı başarılı. Ana sayfa, `/wiki` ve `/notes` 200, girişsiz `/api/books` 401; wiki dosyaları ve iki sözlük depodakiyle aynı, servis yeniden başlamadan çalışıyor. Girişli ekranlar ve canlı veritabanı incelenmedi. Demo wikisi canlıda **yok**, yalnız yerel deneme kütüphanesinde.

## 2026-12-22 23:45 (+03:00) · main · Model çağrılarını izleme ekranı, wikiye "şunu kaçırmışsın" deme

**Kullanıcı istekleri ve kararları:**
- Modele giden her çağrı diske yazılsın ve çıktısı akan bir ekranda izlenebilsin (örnek: Claude Code'un oturum listesi, Pi'nin web arayüzü). Biten oturum açılıp ona soru sorulabilsin ("niye Voldemort'u kaçırdın").
- Okur "3. kitapta Voldemort'la ilgili yerleri kaçırmışsın" diyebilsin; model o yeri okumuş oturumları bulup onlara düzelttirsin.
- **Yeni kalıcı tercih:** wiki ve harita çıktılarına elle dokunulmaz, hatalı hâlleriyle incelenir. Düzeltme ya üreten koda ya modele yaptırılır. Bu yüzden 17:45 kaydındaki elle düzeltmeler (44 madde eşlemesi, 15 başlık ve ötekiler) **geri alındı**; o kayıttaki "demo verisi biraz daha temizdir" cümlesi artık geçerli değil. Tercihler `docs/agents/memory/` içine de yazıldı.
- Push onayı bu iki özellik içindir. Hazır wikinin canlıya kopyalanması ve okumanın kendiliğinden denetlenmesi ayrıca sorulacak.

**Uygulanan (Local ve VPS ortak; ayrıntı `contracts.md`):**
- `providers/pi-sessions.service.js`: adı olan her çağrı Pi'nin oturum biçiminde bir dosya (`<piHome>/sessions/reader/`). Sohbetler yazılmaz. 30 günden eski olanlar, hesap başına 300 MB'ı aşan en eskiler ve silinen kitabınkiler kendiliğinden silinir.
- `/calls` ekranı (Hesap menüsü → Model çağrıları): `reader-calls.js`, `CallsWorkspace.jsx`, `calls.css`, `ai-calls.controller.js`.
- Wiki sayfasında "Düzeltme iste": `wiki-remark.js`, `wiki/wiki-remarks.service.js`. Bir model yalnız okuma oturumlarının listesini görür, ilgili olanlara tek mesajı yan yana gönderir. Kaynağı kitapta olmayan yanıt alınmaz. Yalnız değişen maddenin sayfası yeniden yazılır.
- Yeni metinler `tr.js` ve `en.js` içinde. Şema ve istem sürümleri değişmedi, okunmuş kitaplar yeniden okunmaz.

**Gerçek deneme (GPT-6 Luna, yerel):** aynı istek dört kez denendi; ilk üçünde bizim araç yanlış maddeye yazdırdı ya da beş oturumdan yalnız birine sordu, düzeltildi (`incident-log.md`). Dördüncüde 3. kitabın beş oturumu yan yana soruldu, 15 saniyede 12 paragraflık "Voldemort" maddesi geldi, sayfası bir dakikada yazıldı. Dört deneme toplam yaklaşık 800 bin token girdi (180 bini önbellekten), 19 bin çıktı; saklı oturumu olmayan kitapta tek istek yaklaşık 250 bin. Luna'nın bu sayfadaki üç küçük hatası olduğu gibi bırakıldı.

**Demo verisi (git dışı):** `ocr-tests/luna-data` Luna'nın dokunulmamış çıktısı, `ocr-tests/luna-fixed` aynısının düzeltme isteğinden sonraki hâli ve sekiz çağrısı.

**Doğrulama:** ortak testler 368/368, okuyucunun tarayıcı testleri `^local:` 40/40 ve `^vps:` 40/40. İki ekran gerçek tarayıcıda (Local) 1440, 1110 ve 375 px'te görüldü. Eklentiye dokunulmadı, testi koşulmadı.

**Doğrulanmayan:** canlıda gerçek modelle düzeltme isteği; yeni ekranlar tarayıcıda VPS modunda; yanlış bir cümleyi bu yoldan çıkartmak gerçek modelle (yalnız hazır yanıtlarla sınandı); Gemini ve Claude ile sayfa yazımı.

**Bilinen sınırlar:** düzeltme isteği harita kartlarını, başlıkları ve görselleri değiştirmez, maddeleri birleştirmez. Bu sürümden önce okunmuş wikilerde haritayı "Sıfırdan yeniden kur" düzeltmeyi siler. `/calls` listesinde satır adları tek başına anlaşılmıyor: kullanıcı, sayfayı yazan çağrının "Voldemort" adını her kitapta çıkacak bir adım sandı (`todo.md`).

**Sıradaki adım:** kullanıcı onaylarsa okuma sırasında sık geçtiği hâlde maddesi olmayan adları kendiliğinden sormak, `sameArticles` çiftlerini kanıtsız uygulamamak ve 7 kitabı ayrı bir klasörde yeniden okutmak (60–80 çağrı, yaklaşık yarım saat).

**Canlı (23:44):** `3290e48` dağıtımı başarılı (81 sn). `/`, `/calls`, `/wiki`, `/notes` 200; girişsiz `/api/books` 401, yapay zekâ uçları tarayıcı dışından 403. Yeni dosyalar ve iki sözlük depodakiyle aynı, servis yeniden başlamadan çalışıyor. Açık bir oturumda `/calls` boş listeyle açıldı (kayıt bu sürümle başlıyor). **"Düzeltme iste" o hesabın hiçbir wikisinde görünmüyor:** 26 kaydın hepsi eski yöntemden, arkalarında okuma oturumu yok; kitap yeni yöntemle okununca çıkar. Canlıda model çağrısı yapılmadı. Öneri: canlıdaki kitaplar yeniden okutulmadan önce okuma iyileştirilsin, yoksa aynı kitaplar iki kez okunur.

## 2026-12-23 00:20 (+03:00) · feature/i18n-wiki · Wiki ve harita ekranları iki dilde

**Kullanıcı isteği ve sınırları:** PR #6'dan sonraya bırakılan adım: wiki ve harita dosyaları, `WikiWorkspace.jsx` ve sunucudaki wiki hizmetlerinin hata ve ilerleme mesajları `tr.js` / `en.js` içine. Dil değişince sayfa yenilenmeden güncellenecek. Wiki mantığı ve yapay zekâ talimatlarının içeriği değişmeyecek, eski wikiler olduğu gibi kalacak. Birleştirmeyi kullanıcı yapacak.

**Uygulanan (Local ve VPS ortak):**
- `reader-wiki.js`, `wiki-page.js`, `wiki-concept-map.js`, `wiki-map.js`, `wiki-filter.js`, `wiki-library.js`: metinler sözlükten, tarihler ve yüzdeler dile göre. Dil değişince açık sayfa, seçili konu, harita ve sınır yerinde kalır.
- Cilt kısaltması Türkçede K1, İngilizcede B1.
- Sunucuda wiki, sayfa, seri, harita ve görsel mesajları `server.*` anahtarlarında. Arka plan işinin saklanan metni `textKey()` ile anahtar olarak yazılır, soran kişinin dilinde `worded()` ile metne çevrilir (`local/src/utils/locale.js`). Eski düz metin kayıtlar aynen gösterilir.
- PR #6'da gözden kaçan iki etiket: sohbet kutusunun "Sorun" etiketi ve hizalama düğmesinin "Kitaptaki gibi" ipucu.
- Uzak `main`deki model çağrıları ekranı ve düzeltme isteği dala alındı, 9 dosyadaki çakışmada iki tarafın davranışı da korundu. Düzeltme hatası da soranın dilinde.

**Çıktı dili:** seçilen dil bütün wiki, sayfa ve harita istemlerine `language` olarak gidiyor. Kayıtlı harita kendi dilinde güncellenir; başka dil için `Güncelle` içindeki çıktı dili seçilir.

**Doğrulama:** birleşik kodda uzun okuyucu testi `^local:` 40/40 ve `^vps:` 40/40, eklenti 10/10, `npm --prefix local test` listesindeki sunucu ve ortak testler gruplar hâlinde geçti (1 test, simge bağı izni istediği için Windows'ta atlandı). Yük altında 2 test düştü: biri geçici klasör silme izni, biri sunucunun 12 saniyede açılamaması; ikisi de yeniden koşulunca geçti. Tam `check` ayrıca çalıştırılmadı. Gerçek tarayıcıda (Local, 1280 px, örnek veri) wiki sayfası, kavram haritası, seri wikisi ve kütüphane haritası açıkken TR/EN değiştirildi; düzeltme formu Türkçe, çağrı ekranı boş hâliyle Türkçe görüldü.

**Doğrulanmayan:** gerçek modelle yeni wiki veya harita üretimi (kota harcar), çalışan bir işin ilerleme satırları ekranda, wiki ekranları telefonda ve VPS modunda tarayıcıda.

**Bilinen sınır:** bir işin içinde oluşan özel hata (ör. kota doldu) işi başlatanın dilinde saklanır.

**Sıradaki adım:** kullanıcı PR'ı inceleyip birleştirir; `main`e birleşince canlıya kendiliğinden dağıtılır.

## 2026-12-23 02:45 (+03:00) · main · Kütüphane terminali

**Kullanıcı isteği ve sınırları:** Pi, kullanıcının kitaplarının bulunduğu klasörde çalışsın; araç çağrısı sınırlanmasın, bütün kitapları tarasın, gerekince internete çıksın, sitenin koduna erişmesin. 32 kitap sınırı kalksın, site yavaşlamasın. `sandbox-runtime` ile `just-bash` önce yalnız belgelerden kıyaslansın, iyisi kurulup plan uygulansın ve gönderilsin. (“Unuttuğun var mı” kontrolünü kullanıcı istemedi, yapılmadı.)

**Karar:** `just-bash` 3.6.5. Yalnız verilen klasörü görür, Windows ve VPS'de kurulum istemez, kendi sınırları vardır. `sandbox-runtime` varsayılan olarak her yeri okutur, sunucuda ek paket ve AppArmor ayarı ister, Windows'ta alfadır. just-bash'in yalıtım eksiği ayrı süreç ve Node `--permission` kilidiyle kapatıldı. Tablo tasarım belgesinde.

**Uygulanan (Local ve VPS ortak):** sohbette `grep` ve `ls` yerine `bash`; wiki okuması, “Düzeltme iste” ve “Model çağrıları”ndan sorulan sorular için aynı terminal; kitap metinleri yüklenince yazılır, silinince silinir; istemler, iki sözlük, `local/library-shell.test.js`.

**Doğrulama:** `npm --prefix local test` 372/373; kalan tarayıcılı yükleme testi yük altında zaman aşımına uğradı, tek başına 7/7 geçti. `^local:` 40/40, `^vps:` 40/40. Gerçek modelle (GPT-6 Luna, yerel): “Snape ve McGonagall kitap başına kaç kez geçiyor” sorusu 7 kitapta tek komutla 15 saniyede yanıtlandı, 14 sayının hepsi gerçek `grep` ile aynı, alıntı kaynağıyla geldi. Wiki tarafında 51 sayfalık bir PDF tek çağrıyla okundu; model terminali kendiliğinden kullanmadı. Aynı oturuma sorulunca 10 kitabı 0,4 saniyede saydı, sonuç yine doğru. Toplam 3 deneme, sohbet dışında yaklaşık 29 bin girdi ve 3 bin çıktı token.

**Doğrulanmayan:** Gemini Pro ile terminal, birçok kullanıcının aynı anda kullanması, VPS'de 100 kitaplık tarama süresi. Tam `check` çalıştırılmadı.

**Sıradaki adım:** canlıda büyük bir kütüphaneyle tarama süresine bakmak; gerekirse 10 saniyelik sınırı ayarlamak.

## 2026-12-23 03:05 (+03:00) · main · İlerlemeyi sıfırlama, site içi onay, iki hata düzeltmesi

**Kullanıcı isteği:** kart üzerindeki ilerleme satırının yanında, üzerine gelince görünen bir sıfırlama düğmesi ve site içi onay; çıkışta da tarayıcı kutusu yerine site içi onay. Bildirilen iki hata: kütüphane haritası açıldıktan sonra wikilerin kilitlenmesi, kapaksız kitabın sürüklenirken çok büyümesi.

**Uygulanan (Local ve VPS ortak):**
- `DELETE /api/books/:id/progress`: yüzde, konum, son okuma zamanı ve “okundu” işareti silinir; notlar ve yer işareti kalır, `positionRevision` artar.
- Yeni `reader-core/reader-confirm.js` (`askConfirm`): sıfırlama ve çıkış kullanıyor. Kitap silme, raf silme, yer işareti kaldırma ve ayar onayları hâlâ tarayıcının `confirm()` kutusunda.
- Harita, wiki listesinin arama kutusunu da siliyordu (`wiki-library.js`); artık silmiyor.
- Kapaksız kapağın iç boşluğu sürükleme kopyasını büyütüyordu (`library.css`, `reader-library-cards.js`); boşluk başlığa taşındı.

**Doğrulama:** `^local:` 40/40, `^vps:` 40/40; hesap, sunucu dosyaları, konum ve sözlük testleri 33/33 (sıfırlama için yeni test dahil). Tarayıcıda (Local) sıfırlama, vazgeçme, kapak ve liste görünümü, telefon boyutu; 9 harita↔wiki geçişi; iki görünümde sürükleme denendi.

**Doğrulanmayan:** gerçek hesapla çıkış (Local denemede giriş kapalı, yalnız pencere denendi). İki hata düzeltmesi için ayrı otomatik test yok. Tam `check` çalıştırılmadı.

**Sıradaki adım:** kullanıcı isterse kalan tarayıcı onaylarını `askConfirm`e geçirmek.

## 2026-12-23 03:17 (+03:00) · main · Haritada kalan süre, boş yanıtın işi durdurması

**Kullanıcı isteği:** kütüphane haritasına modele sormadan hesaplanan kalan süre. Ardından canlıda 17 kitaplık harita “model yanıtı denetimden geçmedi” diye durdu.

**Hatanın nedeni:** Gemini Helium, *Simülakrlar ve Simülasyon* parça 3/3'e iki denemede de boş yanıt verdi. Boş yanıt her zaman hata sayılıyordu; 20.000 karakterden kısa parça bölünemediği için bütün iş 422 ile durdu.

**Uygulanan (Local ve VPS ortak):**
- `library-agent.service.js`: kısa parçada biçimi doğru ama boş yanıt iki denemede de gelirse parça boş kabul edilir, günlüğe `holds nothing to report` yazılır. Uzun parça eskisi gibi bölünür; bozuk JSON ve doğrulanamayan girdiler hâlâ hatadır.
- `wiki/time-left.js`: kalan karakter × bu işte ölçülen hız. OCR bekleyişi hıza girmez, ekranda ayrıca söylenir. Kitap uzunlukları çalışma alanındaki metin dosyalarından gelir (`libraryShell.sizes`).

**Doğrulama:** `^local:` 40/40, `^vps:` 40/40; harita, wiki, terminal, yapay zekâ ve sözlük testleri geçti (yeni `time-left.test.js` ve boş parça testi dahil). Kalan süre yazısı tarayıcıda (Local) örnek sürelerle görüldü. Benzetimde sapma işin %15–90'ında en çok %35.

**Doğrulanmayan:** gerçek modelle kalan sürenin isabeti; canlıdaki boş parçanın içeriği (yerel kopyanın sonu isim dizini). Tam `check` çalıştırılmadı.

**Bilinen sınır:** kısa ve dolu bir parçaya model yanlışlıkla iki kez boş yanıt verirse o parça atlanır, yalnız günlükte görünür. Doğrulanamayan yanıt hâlâ bütün işi durdurur.

**Sıradaki adım:** kullanıcı canlıda “Continue the review” ile haritayı sürdürür; kalan sürenin isabetine bakılır.

## 2026-12-23 04:04 (+03:00) · main · Gemini'ye yarım giden istemler, reddedilen araçta boş yanıt

**Kullanıcı isteği:** canlıda haritayı durduran “Gemini returned an empty answer” hatasını günlüklerden incelemek; Gemini'nin ACP ile çalışması farkını “model Gemini ise” gibi istisna kuralı yazmadan çözmek; Pi'de Antigravity OAuth kullananların güncel çözümünü değerlendirmek.

**Neden:** `agy` bir turda en çok ~192 KB metin alıyor, fazlasını sessizce atıyor; reddedilen araçta da turu yanıtsız bitiriyor. Ayrıntı `docs/agents/incident-log.md`.

**Uygulanan (Local ve VPS ortak):** fark ACP taşıyıcısında kapatıldı (`acp-transport.service.js`, `acp-provider.service.js`): uzun ileti aynı oturuma birkaç turda eksiksiz gider, `mcp_pi_…` araç adı tanınır, reddedilen araçtan sonra yanıt yeniden istenir. Harita, wiki ve sohbet kodu, parça boyutları ve bağlam sınırı değişmedi.

**OAuth kararı:** topluluk eklentileri Google'ın şartlarına aykırı, eklenmedi. İzinli OAuth yolu AI Ultra, zaten destekleniyor.

**Doğrulama:** yapay zekâ testleri Node 24.24 ile geçti; gerçek `agy` ile uzun ileti ve reddedilen araç denendi. Sunucudaki `agy` ile de geçici klasörde 3 araçlı sohbet ve 2 uzun ileti (~350 KB) 5/5 geçti. Tam `check` ve canlı harita koşusu çalıştırılmadı. Geliştirme bilgisayarındaki Node 22.14, `local/package.json`'un istediği 22.19'dan eski; Pi testleri onunla açılmaz.

**Sıradaki adım:** dağıtımdan sonra yarım okunmuş parçaların kayıtlı notları için kullanıcı kararı, sonra haritayı sürdürmek.

## 2026-12-23 04:13 (+03:00) · main · Kendi sıram hesaba geçti, API belgesi

**Kullanıcı isteği:** bilgisayarda kurulan “Kendi sıram” telefonda aynı görünmüyordu; bütün endpoint'lerin belgesi; yarım okunmuş harita notları silinmeden haritanın sürmesi.

**Neden:** sıra ve sıralama türü yalnız tarayıcı çerezindeydi (`reader-device.js`), hesapta kaydı yoktu.

**Uygulanan (Local ve VPS ortak):** `GET`/`PUT /api/books/order`, `library_order` tablosu (`library-shelf.model.js`), hesap silinince o da silinir. Kütüphane her yüklenişte hesabın sırasını alır; çerez yalnız kopya. Hesapta sıra yoksa bu tarayıcının `custom` sırası hesaba yazılır. Kapak/Liste/Seri görünümü cihazda kalır. Kayıt başarısızsa kullanıcıya söylenir. `docs/api.md`: 120 adresin tamamı, yollar kodla karşılaştırıldı.

**Karar:** yarım okunmuş parçaların notları silinmedi; harita kaldığı yerden sürer, o parçaların eksik sonu okunmadan kalır.

**Doğrulama:** hesap, sunucu dosyaları ve sözlük testleri 31/31, cihaz/kart/sözlük 10/10. Okuyucu testleri `^local:` 40/40, `^vps:` 40/40. İki ayrı tarayıcı profiliyle: sürükleme, tür değiştirme, eski çerez sırasının taşınması, kayıt hatası.

**Bilinen sınır:** açık duran öteki cihaz yeni sırayı kütüphane yeniden yüklenince görür. Hesapta sıra yokken ilk açılan ve “Kendi sıram” seçili cihazın sırası hesaba yazılır.

**Sıradaki adım:** dağıtımdan sonra kütüphaneyi önce bilgisayarda açmak.

## 2026-12-23 04:46 (+03:00) · main · Harita sadeleşti, sıralı arama, tam ekran, sayfa yazımında kalan süre

**Kullanıcı isteği:** biten haritadaki bağlar incelemek için fazla karmaşıktı; tasarım becerileriyle elden geçirilmesi, hesapların mümkünse tarayıcıda yapılması, tam ekran seçeneği. Ayrıca kalan süre wiki sayfaları yazılırken görünmüyordu.

**Neden:** ağ, bütün kitapların kendi kavramlarını da birlikte çiziyordu (8 kitapta 714 düğüm, 1570 çizgi); oysa kitaplar arasında ~130 bağ var. Kalan süre yalnız okuma aşamasında hesaplanıyordu. Hesaplar zaten tarayıcıdaydı, sunucu yalnız kayıtlı haritayı gönderiyor.

**Uygulanan (Local ve VPS ortak):** ağda yalnız kitaplar ve bağ sayıları; kitaba tıklayınca kartlar, iki kitap için gerekçeli tablo; şeritlerde her hat tek satır, tıklayınca açılır; tam ekran düğmesi (`wiki-map.js`, yeni `wiki-map-boards.js`, `app.css`, sözlükler). Sayfa yazımında da kalan süre (`time-left.js`, `wiki-pages.service.js`).

**Haritada arama:** “fluffy” aranınca Fluffy the Three-Headed Dog öne çıkmıyordu; arama ad ile metni bir tutuyor, ağ da sıra göstermiyordu. Sonuçlar artık sıralı liste: önce adı uyanlar, sonra metninde geçenler. Büyük “I” harfi `ı` sayıldığı için “imperius” bulunmuyordu, o da düzeldi.

**Doğrulama:** kullanıcının kendi haritasıyla masaüstü, tam ekran ve telefon genişliğinde bakıldı; ağın çizimi 332 ms yerine 11 ms. Harita, wiki, sözlük ve sunucu dosyası testleri 148/148. Kalan süre gerçek Gemini işiyle denenmedi; iPhone yalnız benzetimle denendi.

**Herkese açık kopya:** `IremXErkan/reader-buddy` için gizli bilgi, `.env`, anahtar ve iç notlar olmadan ayrı bir kopya hazırlandı; ilk hâliyle tek commit olarak gönderilir.

**Sıradaki adım:** canlıya almadan önce sunucuda süren yapay zekâ işi olmadığına bakmak; deponun görünürlüğünü İrem açar.

## 2026-12-23 06:10 (+03:00) · main · Harita tuvale geçti, wiki kayıtları korunur, harita ve sohbet promptları düzeltildi

**Kullanıcı isteği:** 17 kitaplık harita donuyordu; bağlar ve üzerlerindeki kısa cümleler kalsın, yakınlaştıkça derinleşsin, istenince bütün kavramlar bir arada görünsün. Seriler şeritlerde yan yana dursun; yana kaydırma yalnız çok kitapta olsun. Prompt eleştirisinden bilinçli tercih olmayanlar düzeltilsin. Yeni okuma eski wikinin üzerine yazmasın.

**Neden:** ağ 1100 DOM düğümü ve 2351 SVG yolu çiziyordu. Fihrist başlıkları wiki maddesine yalnız ad benzerliğiyle bağlanıyordu. Bağlantı kuran çağrı kavramın özetini değil alıntısını görüyordu. Haritanın wikisi tek kayıttı, her okuma onu değiştiriyordu.

**Uygulanan (Local ve VPS ortak):**
- Harita: `wiki-map-canvas.js`, `wiki-map-ties.js`, `wiki-map-search.js` (yeni), `wiki-map-boards.js` kalktı; seçilen kavramın metni haritanın altında açılır, fihrist haritanın hemen altında. Şerit sütunu en az 44 px, sığmayan kitaplar yana kayar.
- Wiki: önceki okuma `unified:<kitap>@<tarih>` olarak saklanır (“Önceki okuma”); eski harita kendi wikisine bağlanır, harita silinince wiki de geri döner.
- Promptlar: fihrist başlığı `wikiArticle` ile maddesini söyler; birleştirme çağrıları özet alır ve hesap sunuyorsa yüksek düşünme düzeyiyle gider; sohbet promptu İngilizce, yanıt dili son satırda.
- `local/scripts/compare-maps.js`: kayıtlı haritaları ölçer.

**Bilinçli tercihler (değişmedi):** normal sohbette spoiler koruması prompt kuralıdır, bağ kuralı katıdır, etiketler serbesttir, okuma adımında araçlar açıktır.

**Doğrulama:** sunucu testleri 387/387, okuyucu testleri `^local:` 41/41, `^vps:` 40/40. Gerçek Gemini Helium ile yerelde: Harry Potter 1-2-3'te kitaplar arası bağ 15 → 53 (eskisi 17 kitapla kurulmuştu, karşılaştırma tam eşit değil; birkaç bağ zorlama). IPC artımlı eklendi: 2 çağrı, 27 sn, 53 bağın hepsi korundu, fihristte 9/9 başlık maddesine açılıyor (eskiden 2/12). Şeritler 204 kitapla denendi.

**Doğrulanmayan:** 17 kitabın yeni promptlarla kurulumu, token harcaması, sohbetin İngilizce promptla gerçek yanıtları.

**Bilinen sınır:** harita bitince wiki sayfaları kendiliğinden yazılmaya başlar ve kotadan harcar. Wikide üretilen resim “Model çağrıları” listesine düşmez.

**Sıradaki adım:** canlıda “Sıfırdan yeniden kur”; değişmeyen roman okumaları kayıttan gelir, kurgu dışı kitaplar yeniden okunur.

## 2026-12-23 06:52 (+03:00) · main · Karakterler bütün wikiyle gelir, sağlayıcı başına ikinci hesap, haritadan doğru wiki maddesi

**Kullanıcı isteği:** karakterlerin wikideki görünüş ve kişilik tasvirleri sohbete gelmiyordu. Karşılıklı soruyla karar verildi: açık kitabın bütün karakterleri baştan listede olsun, wikinin tamamı verilsin, spoiler'ı yalnız sistem promptu engellesin; 5. kitapta 1'den 5'e bütün notlar gelsin ama kişilik açık kitabınki olsun. Ayrıca: kota bitince ikinci hesapla sürdürmek (kendiliğinden değil, sorarak), wiki resimlerinin ve resim aracıyla çizilen karakterlerin “Model çağrıları”nda görünmesi, haritadaki “Wiki sayfasını aç” düğmesinin doğru maddeyi açması, açılmayan menüler.

**Neden:** kişinin wiki sayfası yazılmışsa kısa notları atılıyordu; sayfa da okuma konumundan sonrasına dayandığı için gizlenince karaktere bir şey kalmıyordu. Harita notunun adı çoğu zaman bir maddenin adı değildir. Menüler harita hazırlanırken bilerek kilitliydi, ama ekranda yazmıyordu.

**Uygulanan (Local ve VPS ortak):**
- Karakter: `character.service.js` (`volumesOf`, cilt cilt profil, 40 000 karakter), okunmamış olaylar `NOT READ YET` işaretiyle gider; kural `prompts.service.js` → `storyNow`. Kitap araçları yine okuma konumunda biter. Çizim açık kitabın görünüşüne göre yapılır.
- İkinci hesap: yeni `account-slots.service.js`, `POST /api/ai/accounts/:provider/switch`, `connect { add }`, `DELETE ?account=n`; kota bitince sohbette ve haritada “n. hesapla devam et”.
- Resim çağrıları kaydedilir (`pi-sessions.service.js` → `record`); kütüphaneden açılan sohbette karakter listesi yüklenir; `wiki-links.js` → `entryForNote`; kilitli menülerin nedeni ekranda.

**Doğrulama:** sunucu testleri 390/390, `tests/reader-core` 83/83, okuyucu testleri `^local:` 41/41, `^vps:` 40/40. Canlı veriyle yalnız okuyarak: Harry Potter 1'de 6 yerine 19 karakter, 18'inin görünüşü, hepsinin kişiliği var. Hesap ekranı, kota sorusu ve harita düğmesi tarayıcıda taklit yanıtlarla görüldü.

**Doğrulanmayan:** gerçek modelle karakter sohbeti (spoiler'ı ne kadar sakladığı) ve gerçek ikinci hesap bağlama. Sağlayıcıların birden çok hesaba izin verip vermediğine bakılmadı.

**Sıradaki adım:** sohbetteki kaynak etiketinin koyu zeminde okunmayan lacivert rengi.

## 2026-12-23 07:02 (+03:00) · main · Eksik wiki sayfalarını başka hesap ve modelle yazma

**Kullanıcı isteği:** Harry Potter serisinin sayfaları yazılırken Gemini kotası bitti (sunucuda 416 maddeden 234'ü yazılı, 5. kitap 70/93, 6. ve 7. kitap ile Cursed Child boş). Kalanlar GPT hesabıyla sürdürülebilsin.

**Neden:** sayfaları her zaman kitabı okuyan model yazıyordu; hesabı bağlı kaldıkça ayarlardaki seçim etkisizdi. Sunucu başka modeli zaten kabul ediyordu, eksik olan ekrandaki seçimdi.

**Uygulanan (Local ve VPS ortak):** “Sayfaları yaz / Kalan sayfaları yaz” düğmesinin yanında bağlı hesapların ve modellerin listesi (`reader-wiki.js` → `pageWriterOf`, `fillWriters`). Varsayılan yine kitabı okuyan modeldir, seçim sayfa yenilenince sıfırlanır. Yazılmış sayfalar korunur. Düzeltme isteği ve çizim eski kurala (`writerOf`) bağlıdır.

**Ölçüm:** bir sayfa çağrısındaki yaklaşık 19 bin tokenın 13 bin kadarını `agy` kendisi ekler (istek uzunluğu ile sayılan token farkından); önbellek çağrıların beşte birinde devreye giriyor. Tek uzun oturum bunu azaltmaz. Azaltma fikirleri uygulanmadı: küçük maddeleri çağrı başına daha çok toplamak, sayfayı açılınca yazmak.

**Doğrulama:** wiki ve sözlük testleri 62/62. Tarayıcıda gerçek haritanın kopyası ve temsili hesaplarla: GPT seçilince istek GPT ile gidiyor; 1400 ve 375 px.

**Doğrulanmayan:** gerçek GPT hesabıyla sayfa yazımı.

**Sıradaki adım:** canlıda kalan 182 sayfayı GPT ile yazdırmak (kullanıcı başlatır).

## 2026-12-23 07:05 (+03:00) · main · Kitabın stili okuyucunun arayüzüne taşmaz

**Kullanıcı isteği:** sohbet yanıtındaki kaynak etiketi koyu zeminde lacivertti, okunmuyordu.

**Neden:** kitabın kendi stil kuralları bütün sayfaya uygulanıyordu; Harry Potter EPUB'undaki `a[href] { color: blue }` etiketin rengini eziyordu.

**Uygulanan (Local ve VPS ortak):** `book-resources.js` → `insideChapters` kitabın kurallarını `@scope` ile yalnız bölümlerin içinde tutar. Etikete özel yama yok; kitabın stili arayüzün başka yerini de değiştiremez.

**Doğrulama:** okuyucu testleri `^local:` 41/41, `^vps:` 40/40, `tests/reader-core` 83/83, sunucu testleri 390/390. 11 kitabın 22 bölümünde öğelerin yeri, yazı tipi ve rengi eskisiyle aynı (okurun kendi yazı tipi ve teması kaldırılarak ölçüldü). İlk deneme kitabın `body` yazı tipini düşürüyordu; testler yakaladı, düzeltildi.

**Bilinen sınır:** `@scope` bilmeyen eski tarayıcıda (Chrome 118, Safari 17.4, Firefox 128 öncesi) eski davranış sürer.

**Sıradaki adım:** canlıda karakter sohbetini gerçek modelle denemek (kullanıcı başlatır).

## 2026-12-23 07:53 (+03:00) · main · Uzun wiki sayfaları yalnız istenince; düşünme düzeyi okurun seçtiği; harita yakınlaştırma ve bağ açıklaması

**Kullanıcı isteği:** harita bitince uzun sayfalar kendiliğinden başlamasın, kısa wiki yeterli; isteyen maddeyi tek tek ya da hepsini yazdırsın. Bağları kuran çağrılarda düşünme düzeyi yalnız kullanıcının seçtiği olsun. Haritada düğüme girmeden yakınlaşılabilsin, bağın üstündeki söze basınca açıklaması gelsin, serinin kayıt listesi öteki kitaplar gibi sade olsun.

**Neden:** canlı ölçümde (yalnız okuma, 427 çağrı) Harry Potter'ın uzun sayfaları yaklaşık 3,9 milyon girdi ve 704 bin çıktı token tuttu, okuması 2,4 milyon ve 291 bin. `4ae6400` ile gelen `thinking: 'high'` aynı 17 kitapta bağların çıktısını 70 binden 523 bin tokena çıkarmıştı.

**Uygulanan (Local ve VPS ortak):**
- Sayfalar: `ai-wiki.controller.js` artık iş başlatmaz, yalnız haritanın durdurduğu yazımı sürdürür. `POST /wikis/:bookId/pages` `title`, `all`, `about` alır; tek istekler sıraya girer (`asked`). Maddede “Bu sayfayı yaz”, başta “Hepsini yaz” / “Kalanların hepsini yaz”. Seride madde, okura açık her cilt için ayrı yazılır (`partsOf`). Tek madde yazımı ad çağrısını cilt başına bir kez yapar. Düzeltme isteği yalnız yazılmış sayfaları yeniler.
- Düşünme düzeyi: `pi-runtime.service.js` içindeki yükseltme kodu (`targetFor`) ve testi kaldırıldı.
- Harita: yakınlaştırırken düğüm açılmaz (tıklayınca ya da en yakın sınırda durunca açılır); bağın sözüne basınca açıklama kartı; serinin kayıtları tek satır, ciltlerinkiler altında kapalı.

**Doğrulama:** sunucu testleri 392/392, `tests/reader-core` 83/83, okuyucu testleri `^local:` 41/41, `^vps:` 40/40. Yazma düğmeleri 17 kitaplı haritanın kopyasında taklit yanıtlarla, 1300 ve 390 px'te görüldü.

**Doğrulanmayan:** gerçek modelle tek madde yazımı, bağların yeni maliyeti, gerçek telefon.

**Sıradaki adım:** canlıda bir maddeyi “Bu sayfayı yaz” ile yazdırmak (kullanıcı başlatır).

## 2026-12-23 14:55 (+03:00) · main · Azure kurulumu ve CI/CD için İngilizce belge

**Kullanıcı isteği:** sunucu belgesi Türkçe ve Oracle başlıklıydı; canlı Azure kurulumunu ve CI/CD akışını anlatan kısa bir İngilizce belge.

**Uygulanan (yalnız belge):** `docs/deployment.md` (yeni): sunucu, ilk kurulum, `deploy.yml` adımları, yedek ve geri alma, yaşanan dağıtım sorunları. `README.md` Deployment bölümüne bağlantı.

**Karar:** sunucu adresi, bölge, hesap ve anahtar yazılmadı; yalnız sır adları var. `vps/README.md` değişmedi.

**Doğrulama:** adımlar `deploy.yml`, `install-release.sh`, `nginx.conf`, 2026-12-20 günlük kaydı ve `incident-log.md` ile karşılaştırıldı; belge bağlantıları kontrol edildi. Kod değişmediği için test çalıştırılmadı.

**Sıradaki adım:** `vps/README.md` başlığındaki Oracle ifadesini güncellemek.
