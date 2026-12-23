# Reader — Agent çalışma kuralları

Bu dosya kısa tutulur: mimari, sürüm sınırları, korunacak ana sözleşmeler ve test akışı. Ayrıntılar iki yerde, **yalnız ilgili alana dokunurken** okunur (dosya adı/anahtar kelimeyle ara, baştan sona okuma):

- `docs/agents/contracts.md` — her alanın ayrıntılı sözleşmesi, eşikleri ve sürüm numaraları (metin katmanı, taranmış sayfa, yerleştirilmiş sayfa, TTS, telefon düzeni, arama, konum…).
- `docs/api.md` — bütün REST adresleri; yol veya yanıt değişince güncellenir.
- `docs/agents/incident-log.md` — bilinen limitler ve hata günlüğü (**belirti → neden → sürüm → çözüm → doğrulama**), test süreleri, VPS dağıtım notu.
- [günlük.md](günlük.md) — her push'un devir notu. İşe başlamadan önce son kaydı ve çalışacağın konudaki ilgili kayıtları oku. Güncel iş listesi [todo.md](todo.md) içindedir.

## Her push öncesinde sohbet özeti

- Her push öncesinde kökteki `günlük.md` dosyasının sonuna Türkçe bir devir notu ekle. Tarihi (İstanbul saati), dalı ve konuyu başlığa yaz. Aynı gün birden çok push varsa ayrı kayıt aç ve önceki kayıtları koru.
- Son push'tan beri kullanıcının isteklerini, değişen tercihleri, kararların gerekçelerini, etkilenen dosya ve sürümleri, test sonuçlarını, doğrulanmayan noktaları ve sıradaki somut adımı kısaca yaz. Planlananla uygulananı ayır. Kararı anlamak için gereken şemaları ve bağlantıları koru.
- Ham sohbeti, kişisel bilgileri, anahtarları, oturum verilerini veya tek kullanımlık giriş bağlantılarını kaydetme. Push'tan önce özetin gönderilecek commit'lerde yer aldığını kontrol et. Başarısız gönderimi aynı commit'lerle yeniden denerken kaydı çoğaltma.

## Her feature ve hata düzeltmesinden önce

1. Bu dosyayı, sonra değişecek alanın `contracts.md` maddesini ve kodunu oku. Belge kodla çelişirse kod/runtime kanıtı esastır; yanlış bilgiyi düzelt.
2. İstenen davranışı, etkilenen sürümleri, ilk deneme sürümünü ve en küçük doğrulama senaryosunu belirle. Repo/araçlardan bulunabilen bilgiyi kullanıcıya sorma.
3. Kullanıcının bildirdiği hata veya çalışan davranış kanıttır; aynı pahalı kontrolü yalnız yeniden teyit için çalıştırma.
4. Yeni teknik limit öğrenilirse `incident-log.md`’ye kısa kayıt ekle; sözleşme değişirse `contracts.md`’deki maddeyi güncelle. Bu dosyaya yalnız mimari/kural düzeyindeki değişiklik girer. Geçici araç hatasını ürün kısıtı gibi yazma; gözlenmeyen çıkarımı belirt.
5. Hata düzeltirken tek vakaya özel kural/eşik ekleme: kök nedeni bul, mevcut genel kuralı düzelt. Yeni özel durum eklemeden önce var olan kuralın genelleştirilip genelleştirilemeyeceğine bak.

### Sürüm sınırları

| Alan | Local | VPS |
| --- | --- | --- |
| Çalışma ortamı | Node/Express, aynı bilgisayar | Ortak Node/Express sunucu; `vps/server.js` yapılandırma girişi |
| Kitap/ilerleme | Yerel disk + `reader.db` (SQLite) | VPS diski + `reader.db`; kullanıcı sahipliği/kimlik doğrulama |
| EPUB/HTMLZ düzen paketi | Disk dosyasından arka plan worker + kalıcı cache | Aynı |
| Sayfalama | Güncel ekran/font/CSS ile tarayıcı ölçümü | Aynı |
| PDF | Ortak yerleşik font, kaynak yer işareti, üç düzen, döşemeli kaynak viewer | Aynı |
| Metinsiz PDF’ye metin (metinli PDF → EPUB) | Aynı makinede (Tesseract + PP-OCR + CPU/CUDA GLM-OCR) | Kendi CPU’su, kurulu OCR düzeyleri. Dengeli ve En yüksek için ev işçisi açıkça seçilebilir. |
| Yükleme | Gerçek HTTP aktarımı + disk kaydı | Aynı; hesap/owner sınırı |
| Yükleme kuyruğu | Yalnız açık sekme belleği | Aynı |

### İlk nerede uygula ve dene?

| Feature türü | İlk hedef | Sonra |
| --- | --- | --- |
| Ortak okuyucu UI, font/renk, PDF, yer işareti, sayfalama | **Local**, izole veri + gerçek tarayıcı | Ortak modülde uygula; VPS adapter/auth farklarını hedefli kontrol et |
| Disk API, layout worker/cache, yükleme | **Local** sunucu + ilgili Node testi | VPS modu |
| VPS sahiplik, metin kuyruğu, lease, ev işçisi | **İzole VPS modu**, sonra gerçek CPU/worker | Local’in aynı-makine sınırını koru |
| CUDA/model/inference | Gerçek **local/compute** motoru, tek sayfalık vaka | CPU etkileniyorsa VPS CPU |

Feature’ın gerçek bağımlılığını en ucuz doğrulayan sürümü seç; doğrulayınca **mümkün olan diğer sürüme de uygula ve doğrula**. Uyumsuz sınırı sessizce aşma, feature’ı sessizce daraltma, sahte fallback ekleme; gerçek uyumsuzlukta kullanıcıya sor.

## Kod haritası ve ana sözleşmeler

Ayrıntı ve eşikler: `docs/agents/contracts.md`.

- **Frontend (React + Vite + Tailwind CSS v4)** `frontend/src/` altındadır (`components/`, `pages/`, `hooks/`, `services/`, `i18n/`, `styles/app.css`). Tüm görünür metinler (React, `reader-core` ve sunucunun ekranda görünen mesajları) tek sözlükten okunur: `frontend/src/i18n/{tr,en}.js` + `index.js` (`t`, `live`, `onLocaleChange`; sözleşme `contracts.md` → “Arayüz dili”). Derleme çıktısı `frontend/dist/` (`npm --prefix frontend run build` veya `npm --prefix local run build:frontend`), `local/src/middleware/static-assets.js` tarafından `/v/<build>/` önbellekli ve sıkıştırılmış olarak sunulur; `frontend/src/styles/app.css` Tailwind Preflight’i küresel yüklemez (yalnız `body[data-page="admin"]` altına sınırlar), böylece `#book-content` içindeki yayıncı tipografisi ve satır içi görseller korunur.
- **Okuyucu çekirdeği tek kod**: `reader-core/reader-app.js` + `style.css` Local ve VPS’de ortaktır; kütüphane kartı/sıralaması `reader-library-cards.js`, kitap düzenleme penceresi `reader-book-edit.js`, kartın “Metin” menüsü `reader-text-menu.js`, sohbet `reader-chat.js` ve karakter menüsü/yüzü/sesi `reader-character.js`, wiki `reader-wiki.js` (Local/VPS `/reader-core/` whitelist’iyle sunulur). React kabuğu (`frontend/src/hooks/useReaderBootstrap.js` + `frontend/src/services/*`) yalnızca platform adaptörünü ve REST istemcisini bağlar; okuyucu davranışını adaptöre kopyalama.
- **Ortak modüller** `reader-core/` altındadır (`text-layer-meta.mjs`, `edge-speech.js`, `speech-client.js`, `reader-position.js`, `reader-device.js`, `reader-search.js`). Sürümler için ayrı PDF/okuyucu implementasyonu yazma. Sunucu tarafı ortak kuralları aynı ESM dosyasından dinamik `import()` ile kullanır; ikinci kopya yazma.
- **Sunucu (Express MVC)** `local/src/` altındadır (`config/`, `models/`, `controllers/`, `routes/`, `middleware/`, `services/`, `utils/`, `app.js`, `index.js`); `local/server.js` ve `vps/server.js` bunu başlatır. Kitap/hesap/sohbet/wiki/kuyruk kaydı `DATA_DIR/reader.db` (SQLite, tek merkezi şema göçü `local/src/config/database.js`) içindedir. Okuma için PDF CPU işleri `pdf-pool.js` worker thread’lerine, OCR işleri ayrı arka plan süreçlerine gider. API yalnız aynı köken. Giriş kapalıyken başka kökenden değiştiren istek 403. VPS’de sahiplik ve 401 sınırı korunur. `DISABLE_AUTH=true` yalnız izole loopback smoke içindir.
- **Yapay zekâ / Sohbet / Wiki / Kasa** tek ana motor olarak **Pi** (`local/src/services/ai/`) kullanır (`providers/` içinde `pi-runtime` ve Gemini Pro için `agy` ACP; `chat/`, `characters/`, `wiki/`, `vault/`); eski yedek CLI sohbet/wiki yolu kaldırılmıştır. Kasa araması (`vault/search.service.js` + tek paylaşılan `vault/qmd-worker.mjs`) tüm kullanıcılar arasında tek `QMDStore`/model örneğini kullanıcı başına koleksiyonla (`v_<sha256>`) paylaşır; varsayılan SQLite FTS5’tir, QMD hibrit hata verince sessizce FTS5’e düşmez.
- **PDF metni** her zaman PDF’nin kendisinden okunur (`local/pdf-text.js`, ortak `local/pdfjs-runtime.mjs`, `pdf-graphics.mjs` / `pdf-layout-core.mjs`). Sayfa OCR’ı yoktur; akış **metinsiz PDF → metinli PDF → EPUB**. Kaynağın italik/kalın/göreli boyutunu koru; metin katmanına kaynakta olmayan font/vurgu uydurma. Native düzen değişince `NATIVE_LAYOUT_VERSION` artırılır.
- **Metin katmanı hattı** `local/text-layer/` (`pipeline.mjs`, `scanned.mjs`, `rtl-path.mjs`, `writer.mjs`, `cli.mjs`, `process.mjs`) + Python işçisi `local/document-ocr-worker.py`. Düzeyler `low` (Tesseract + PP-OCR şüpheli satır), `mid` (PP-OCR), `high` (PP-OCR + GLM-OCR formül, CPU veya GPU). Metin uydurulmaz; doğrulanamayan kelime sayfa kalitesine yazılır. Hat değişince `PIPELINE_VERSION` (ev işçisi `compute/worker.py` ile aynı olmalı).
- **Metin kuyruğu/sürümleri**: `local/src/models/text-layer-job.model.js` (SQLite `text_layer_jobs` tablosu + eski JSON göçü), `local/text-layer-editions.js`; metinli PDF gizli ayrı kitaptır (`editionKind:'text-layer'`), kaynakla tek konum/ayraç paylaşır. EPUB: `local/pdf-epub.js` (`EDITION_VERSION`).
- **Disk layout**: `local/layout-source.js`, `layout-worker.js`, `layout-queue.js`; tarayıcı adaptörü `reader-core/server-reader.js`. EPUB sayfalama `epub-pagination.js` + `epub-object-view.js` (tasarım `docs/epub-pagination-design.md`).
- **Konum/ayar/ayraç/arama**: `reader-position.js` (revizyonlu konum, eskiye `read` yazımı reddedilir), `reader-device.js` (cihaz bazlı ayarlar), `reader-bookmark.js`, `reader-search.js` + `local/book-search.js` (Local/VPS sunucuda arar).
- **Sesli okuma**: uygulama okuması `reader-tts.js` + `reader-cloud-speech.js`; sunucu TTS `local/speech.js` (`msedge-tts` npm paketi, yalnız Local/VPS; `DISABLE_SPEECH=true` kapatır), istemcisi `reader-core/speech-client.js` + `reader-core/edge-speech.js` (okuyucu sayfası ve eklenti ortak). Edge Read Aloud uyumu `reader-link-history.js` + `reader-theme.css`; Edge’in kendi vurgu stilini değiştirme, metnin üstüne şeffaf/etkileşimli katman koyma.
- **Tarayıcı eklentisi** `extension/` (Manifest V3, Chrome/Edge): başka sitelerde makaleyi okuyucunun `createReaderTts`’iyle okur; `extension/build.mjs` onu bellek içi zip olarak paketler (`extension/core/` çalışma zamanında kirletilmez, kaynak tek: okuma/vurgu kodunu eklentiye yazma), makale çıkarımı `extension/article.js`.
- **Hesap/yönetim**: `reader-auth.js` (giriş ve hesap oluşturma ayrı), `local/src/models/account.model.js`, `frontend/src/components/admin/AdminDashboard.jsx` (`/admin`, `ADMIN_UIDS`/`ADMIN_EMAILS`).
- **Ev işçisi**: `compute/worker.py`, `compute/gui.py`, `compute/reader-compute.ps1`; dışarı bağlanır, evde port açılmaz.

## Geliştirme ve test akışı

- Önce ilgili kod/sözleşmeyi bul; bütün depoyu tekrar tekrar tarama. Export/caller değişikliğinde referansları kontrol et.
- Çalışan bağımlılıkları kullan; her feature’da `npm ci`, Chromium/model/Tesseract kurulumu yapma (yalnız gerçekten eksikse).
- Metin katmanıyla ilgisiz işte Python, Tesseract, inference veya ev işçisi başlatma.
- OCR/metin katmanı değişikliğinde test akışı `CLAUDE.md`’dedir (`ocr-tests/`, git dışı).

İlgili mevcut testi seç, her değişiklikte hepsini çalıştırma:

| Değişen alan | İlk testler |
| --- | --- |
| PDF native metin/yerleşim/figür/tarama | `local/pdf-layout.test.js`, `local/pdf-text.test.js` |
| EPUB layout paketi, worker/cache | `local/layout-queue.test.js`, `tests/reader-core/layout-bundle.test.mjs` |
| Sekmelik upload kuyruğu | `tests/reader-core/upload-queue.test.mjs` |
| Auth/owner sınırı | `local/firebase-auth.test.js` |
| Hesap, cihaz ayarları, konum, ayraç, yönetim API’si | `local/accounts.test.js`, `local/account-api.test.js`, `tests/reader-core/reader-position.test.mjs`, `tests/reader-core/reader-device.test.mjs` |
| Metin kuyruğu, metinli PDF, EPUB, işçi API’si | `local/text-layer-jobs.test.js`, `local/pdf-text.test.js`, `local/pdf-epub.test.js` |
| Metin katmanı hattı | Otomatik test yok: `node local/text-layer/cli.mjs` ile gerçek PDF’in 1–2 sayfası, sonra `GET /api/books/:id/pdf/pages/:n` |
| Kitapta ara | `tests/reader-core/reader-search.test.mjs`, `local/book-search.test.js` |
| Tarayıcı eklentisi, sesli okuma çekirdeği | `tests/extension.test.cjs` (Chromium), `tests/reader-core/reader-tts-text.test.mjs` |
| Görünür okuyucu, ilerleme, ayarlar | `tests/reader.test.cjs`, önce sürüm filtresiyle |

Komutlar depo kökünden, gerçek Node.js (`^22.13.0 || >=24`) ile:

```sh
node --test local/layout-queue.test.js          # yalnız değişen alan
npm --prefix local test                          # ortak davranış testleri (Chromium/Firebase/model açmaz)
node --test --test-name-pattern="^local:" tests/reader.test.cjs   # tek sürümün okuyucusu (^vps:)
npm --prefix local run check                     # yalnız ÇOK büyük/paylaşılan yeniden yapılanmada (~5-10 dk); küçük/orta işte çalıştırma
```

- UI değişikliğinde gerçek yüzeyi aç, etkileşimi yap, sonucu gör; test tek başına görsel kanıt değildir. Mock echo, kaynak-metin araması veya sürüm numarası pin’i feature doğrulaması sayılmaz.
- Başarısızlıkta dar vakayı düzeltip onu tekrar çalıştır; her küçük editten sonra tam `check`’e dönme.
- **Hız kuralı (kullanıcı isteği 2026-11-15):** süreç hızlı ilerlesin. Varsayılan doğrulama: ilgili dar test + 10–12 sayfalık test PDF’i (ve görünür yüzeyde gerçek bakış). Tam `check`, plan kapısı, bütün set/kitap koşulları ve uzun ölçümler **yalnız çok gerekli** görüldüğünde (paylaşılan modül yeniden yapılanması, sürümler arası sözleşme) çalıştırılır; çalıştırılmadıysa son yanıtta söylenir. 380 sayfalık kitabın tamamını koşma; kullanıcı “test çalıştırma” derse yalnız değişen davranışa bak.
- Yalnız doküman değişikliğinde yolları/komutları kontrol et; suite/emülatör/model başlatma.
- Tek alt vaka seçimi, Chromium/Edge farkları ve diğer runner limitleri: `incident-log.md`.

## Güvenli temizlik ve teslim

- Yerini yeni uygulama alan, caller’ı kalmamış eski kodu kaldır; gereksiz uyumluluk kopyası bırakma. **Feature dışı belirsiz silme yapma.**
- Kullanıcının kitaplarını, `uploads/`, kütüphane kaydını, `.env`, Firebase/SSH kimlik bilgilerini, `.venv-ocr`, modelleri ve pahalı test runtime/cache’lerini silme veya sıfırlama. Kendi test verini gerçek veriden ayır.
- Geçici debug script/servisini iş bitince kapat/kaldır. Beklenmeyen dosya değişikliğini kullanıcınınki say, üzerine yazma.
- Deployment birim testin yerine geçmez. Commit/push/deploy istenmişse yapılanı ve gözlenen canlı sonucu bildir.
- Son yanıt: değişen davranış, uygulandığı sürümler, gerçekten koşulan test/sonuç, kalan gerçek limit. Çalıştırılmayan kontrolü başarılı gösterme.
