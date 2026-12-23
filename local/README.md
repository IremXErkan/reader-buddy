# Ink Reader — Local (Node.js) Sürümü

Bu klasör, yerel ağınızda (Wi-Fi / LAN) veya çevrimdışı (offline) bilgisayarınızda çalışan bağımsız Node.js sunucu sürümüdür.

## Özellikler

- **Yerel Depolama:** Kitaplar ve kapaklar yerel diskte (`uploads/`) saklanır, harici bulut servisine ihtiyaç duymaz.
- **Yerel Veritabanı:** Kitap listesi, okuma ilerlemesi ve hesaplar `reader.db` (SQLite) dosyasında tutulur; yedekleme için `node local/library-store.js --backup <klasör>` kullanılır.
- **Ağ İçi Senkronizasyon:** Aynı Wi-Fi ağındaki telefon, tablet veya diğer bilgisayarlardan sunucu IP adresi ile erişilebilir.
- **Sayfa Sayfa ve Kaydırma Modları:** CSS Column tabanlı yatay sayfa modu ve dinamik bölüm pencereli dikey kaydırma modu.
- **EPUB, PDF, HTML Desteği:** Kitap içi arama, sayfa atlama (G kısayolu), metin boyutu, yazı tipi ve tema özelleştirmeleri.
- **Uygulama Sesli Oku (Web Speech):** Turuncu düğme açık sayfanın ilk görünür kelimesinden başlar. Kelime/paragraf vurgusu, hız ve ses seçimi vardır; boyut/font ve kaydırma↔sayfalı mod değişiminde kaynak metin ve konuşma korunur. Kullanıcı uzağa kaydırınca takip bırakılır; Play son kelime ekrandaysa oradan, değilse mevcut görünümden sürer. Bölüm/PDF sayfa sonlarında sonraki metne geçilir; sayfa göstergesi ve ilerleme gerçek konumu izler. İçindekiler veya sayfaya-git eski okumayı duraklatır; Play gidilen sayfadan başlar. Kapatma konumu değiştirmez. Tarayıcının Edge Read Aloud özelliğinden ayrı `speechSynthesis` kullanır; kelime hassasiyeti seçilen sesin `boundary` olaylarına bağlıdır.
- **Metinsiz PDF → metinli PDF → EPUB:** Taranmış veya harfleri çizim olarak kaydedilmiş PDF’nin seçilen sayfalarına kelimesi kelimesine görünmez metin katmanı (Ekonomik: Tesseract + PP-OCR, Dengeli: PP-OCR / modeli olmayan dilde Tesseract, En yüksek: Dengeli + GLM-OCR ile LaTeX formüller); sayfa bazlı kuyruk ve EPUB’a dönüştürme.
- **Sunucu düzen paketi:** EPUB/HTMLZ bölüm metni, CSS ve görsel ölçüleri arka plan worker’ında hazırlanıp diskte saklanır; sayfa hesabı tarayıcıda mevcut ekran/font ayarlarına göre yapılır.
- **Okurken kitap ekleme:** Üst okuyucu menüsündeki `+`, çoklu seçim ve art arda ekleme; kitap adı tooltip’i olan küçük yüzde dairesi, sekme kapanırken bekleyen iş uyarısı.
- **Cihaz bazlı ayarlar:** Her cihazın yazı boyutu, satır aralığı, sayfa genişliği, kenar boşluğu, okuma modu ve teması hesapta (`reader.db`) ayrı saklanır; yeni telefon 17 px, tablet 20 px, bilgisayar 24 px ile başlar. Firebase'siz yerel modda tek “local_user” hesabı kullanılır.
- **Ayraç ve kaldığın yer:** Üst çubuktaki ayraç düğmesi (**B**) ile devam edilecek cümleye dokunun; kitap başka cihazda o cümleden açılır. Konum revizyonludur; geride kalmış bir cihaz hesaptaki ileri konumu sayfa çevirerek geri alamaz.
- **Giriş ve hesap oluşturma ayrı:** Giriş Yap yeni hesap açmaz; “Hesap oluştur” şifre tekrarıyla hesap açar.
- **Yönetim paneli (`/admin`):** `.env` içindeki `ADMIN_UIDS`/`ADMIN_EMAILS` hesapları için hesaplar, hesap başına disk kullanımı, hesabı kapatma/silme ve tek kitap silme. Ayrıntı: [vps/README.md](../vps/README.md#yönetim-paneli-admin). Firebase'siz tek kullanıcılı yerel modda `ADMIN_UIDS=local_user`. Sunucuda Firebase yönetici anahtarı (`FIREBASE_SERVICE_ACCOUNT_FILE`) varsa Firebase hesaplarını da yönetir.

## Gereksinimler

- [Node.js](https://nodejs.org/) (22.19 veya üstü 22.x ya da 24+; Node.js 24 LTS önerilir)
- npm
- Metin üretmek için (isteğe bağlı): Ekonomik/Dengeli düzeye [Tesseract](https://github.com/UB-Mannheim/tesseract/wiki) (`tessdata_fast` modelleri yeterli), Dengeli/En yüksek düzeye GLM-OCR: [uv](https://docs.astral.sh/uv/getting-started/installation/) ile kurulan ayrı Python 3.12 ortamı; hızlı çalışma için BF16 destekli NVIDIA GPU (CPU yolu yavaştır).

## Kurulum ve Çalıştırma

1. Node.js bağımlılıklarını yükleyin ve React istemcisini derleyin (depo kökünden):
   ```bash
   npm --prefix local ci
   npm --prefix frontend ci
   npm --prefix frontend run build
   ```

2. `.env.example` dosyasını `.env` olarak kopyalayın. Kaynak kod düzenlemek gerekmez:
   ```bash
   cp .env.example .env
   ```
   Firebase kullanacaksanız `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY`, `FIREBASE_APP_ID` ve ilgili diğer alanları kendi projenize göre doldurun. Firebase yapılandırması yoksa tek kullanıcılı yerel mod kullanılır. Önceden oluşturulmuş `firebase-config.js` dosyaları da okunur. `DISABLE_AUTH=true` yalnız güvenilir ev/LAN kullanımı içindir.

3. Yapay zekâ araçlarını (Pi + Gemini Pro için `agy`) proje klasörüne kurun (Windows / Linux / macOS otomatik algılanır):
   ```bash
   npm --prefix local run ai:setup
   ```
   Pi paketleri `local/node_modules/` içinde doğrulanır (eksikse kurulur), `agy` ikilisi ise Git dışı `local/.tools/` klasörüne indirilir. Sadece durum denetimi için `node local/scripts/setup-ai.js --check` kullanılır.

4. Metin üretmede GLM-OCR kullanacaksanız ortamı ve modelleri hazırlayın (isteğe bağlı):
   ```bash
   npm run ocr:setup
   ```
   Sistem GPU ve mimariyi otomatik algılar:
   - **CUDA Destekli NVIDIA GPU (x64):** Otomatik olarak CUDA 12.8 destekli PyTorch kurulur.
   - **CPU / ARM64 (örn. Oracle Cloud Ampere A1, Apple Silicon, VPS):** Standart CPU PyTorch kurulur (`npm run ocr:setup:cpu`).
   Python ortamı `local/.venv-ocr/` altına kurulur. İlk kurulum modelleri indirmek için internet bağlantısı ve disk alanı gerektirir.
5. Sunucuyu başlatın:
   ```bash
   npm start
   ```

6. Tarayıcınızda açın:
   - Bilgisayarınızdan: `http://localhost:3000`
   - Aynı yerel ağdan: `http://<YEREL_IP>:3000`
---

## Kişisel yapay zekâ hesapları

Yerel prototipi `http://localhost:3000` adresinde açın. **Yapay zekâ → Hesaplar** bölümünden sağlayıcıyı seçin. Reader penceresini açık tutun. Şifrenizi yalnızca sağlayıcının sayfasına girin. Hesabınızın ilgili komut satırı istemcisinde model kullanma izni ve kotası olmalıdır.

| Reader düğmesi | Sunucudaki istemci | Tarayıcıda yapılacak işlem |
| --- | --- | --- |
| Claude ile giriş yap | `claude` (Claude Code) | Claude sayfasında izin verin ve gösterilen tek kullanımlık kodu Reader’a yapıştırın. |
| ChatGPT ile giriş yap | `codex` | Reader’daki cihaz kodunu OpenAI sayfasına girin. Gerekirse ChatGPT güvenlik ayarlarında cihaz koduyla girişi etkinleştirin. |
| Gemini ile giriş yap | `agy` (Antigravity CLI) | Google sayfasında onaylayın ve gösterilen kodu Reader’a yapıştırın. |
| Grok ile giriş yap | `grok` | İstemcinin açtığı cihaz onayı sayfasında izin verin. Denenen Grok 2.0.15 bu adımda cursor.com bağlantısı verdi. |

Kullanıcı tarayıcıdan bağlanır. Reader’ı çalıştıran makinede istediğiniz sağlayıcının istemcisini `local/.tools/` dizinine veya süreç kullanıcısının `PATH` yoluna kurun. Windows’ta .exe dosyaları ve Codex’in npm kurulumu tanınır. Denenen sürümler Claude Code 2.1.301, Codex 0.160.0, agy 1.5.30 ve Grok 2.0.15. Sürüm değişikliklerinde giriş ve çıkış biçimlerini yeniden kontrol edin. Gemini modeli `READER_GEMINI_MODEL` ile değiştirilebilir. Özelliği kapatmak için `READER_AI=off` ayarlayın.

**Sohbet** kitapta üst çubuktaki düğmeyle sağdan açılır. Kitabın adı, sayfa, bölüm, düzenlenebilir pasaj ve o konuma kadarki son dört soru-cevap gönderilir. Seçili metin en fazla 12.000, otomatik pasaj en fazla 4.000 karakterdir. Geçmiş sekme belleğinde kitap ve sağlayıcıya göre ayrılır. Bağlıysa Gemini seçilir. Başka bir aboneliği kullanmak için hesabı siz seçersiniz.

**Wiki** için kütüphane başlığından `/wiki` sayfasını açın. Kitabı seçip okuduğunuz son sayfayı ve varsa cildi doğrulayın. Sayfanın sonu dahildir. EPUB ve HTML sayfaları bu cihazın düzeninde ölçülür. PDF için okunabilen bir metin katmanı gerekir. Wiki oluşturmak okuma konumunu değiştirmez. Uzun kitaplarda okunan kısımdan toplam en fazla 60.000 karakter örneklenir. Kategori ve madde başlıklarını seçtiğiniz hesap üretir. **Kaynağı gör** bölümünde alıntıyı ve sayfa bağlantısını bulabilirsiniz.

Serilerde isteğe bağlı web araması seri adını [Apple Books arama servisine](https://performance-partners.apple.com/search-api) gönderir. Eşleşen önceki ciltlerin yayınevi tanıtımları eklenir. Kapsamı **Kaynaklar** bölümünden kontrol edin. Tanıtımlar eksik olabilir ve model açıklamalarında hata veya spoiler riski vardır. Okunan sayfaların dışındaki ciltler için tam metin alınmaz. Yeni sürümler `reader.db` içinde hesaba ve kitaba göre saklanır.

**Kayıtlı wikiler** listesinden bir sürümü seçin. Başka bir cihazda veya Gemini bağlantısı kesildikten sonra da aynı sürüm açılır. Bu işlem kitabı yeniden ölçmez ve model çağrısı yapmaz. **Yeniden oluştur** aynı konum için ayrı bir sürüm kaydeder. İlk prototipteki kayıtlarda sayfa sınırı saklanmadığından bunları açarken ilerideki bilgilere rastlayabilirsiniz. Kitabı veya Reader hesabını silmek ilgili Wiki kayıtlarını da kaldırır. Listedeki **Sil** düğmesi ikinci onaydan sonra yalnızca seçtiğiniz kaydı kaldırır.

Hesap ve model sohbet, tek kitap wikisi ve kütüphane haritasında ayrı seçilir. Bir wiki sürümünü açınca kayıtlı metin gösterilir. Farklı bir modelle yeni bir wiki sürümü için **Yeniden oluştur** düğmesini kullanın.

**Kütüphane haritası** için `/wiki?library` yolunu açın. Telefonda **Kitap seç** listesinin ilk satırıdır. **Kaynaklar ve kitap türleri** bölümünde modelin belirlediği türleri kontrol edin. Atlas tüm kitapları tam metin işler. Kurgu wikisi okuma konumuna göre filtrelenir. Tür belirleme önce başlık, künye ve içindekileri inceler. Gerekirse kısa metin örneği okur ve web seçeneği açıksa yalnız başlığı arar. Belirsiz türler yeniden araştırılabilir. Ders adı verilen kurgu dışı kitaplar ayrıntılı, diğerleri Genel kültür altında kısa fihristte görünür. Metni eksik PDF sayfaları mevcut Dengeli OCR kuyruğuna gider.

Reader metni parçalara ayırıp seçtiğiniz hesaba gönderir. **Son incelemenin kapsamı** bölümünden işlenen metni, notları ve ilgili sayfaları açabilirsiniz. Düğüme tıkladığınızda doğrudan bağlantıları görünür. Notlara gitmek için harita üzerindeki açma düğmesini kullanın.

**Haritayı güncelle** aynı hesap ve modelle önceki notları kullanır. Üretim abonelik kotası kullanır ve sekme kapanınca sunucuda sürer. **Durdur** incelemeyi durdurur. **İncelemeye devam et** ile eşleşen kayıtlı parçalar yeniden kullanılır. **Haritayı sil** işlemi haritayı ve inceleme notlarını kaldırır.

**Arama ayarları** bölümünde Markdown kasasındaki sonuçları aynı sorguyla karşılaştırabilirsiniz. Varsayılan SQLite tam metin aramasıdır. İsteğe bağlı QMD hibrit modu ilk sorguda sunucuda model indirip vektör dizinini hazırlar. Tercihiniz hem sohbetin kasa aramasına hem de harita güncellemesindeki ilgili not aramasına uygulanır.

**Bağlantılar** sekmesinde renkli noktalar maddeyi, renkler kategoriyi gösterir. Düz çizgiler metin içi bağlantıları, kesik çizgiler aynı sayfa veya cilt tanıtımını kaynak gösteren maddeleri belirtir. Bir noktayı seçip maddeyi okuyabilir, yalnız o maddenin çevresini gösterebilir, arayabilir ve kategoriye göre filtreleyebilirsiniz. Madde içindeki bağlantılar ve harita yalnız açtığınız sürümdeki başlıkları kullanır. Adres çubuğundaki bağlantı aynı hesapla aynı sürüm, görünüm ve maddeyi açar.

Sunucu, bağlantıları `DATA_DIR/.reader-ai/` altında Reader kimliğine ve sağlayıcıya göre ayırır. Bu dizin gizli oturum verileri içerir. Dizin erişimini sunucu kullanıcısıyla sınırlayın ve herkese açık yedeklere eklemeyin. **Bağlantıyı kes** Reader profilini siler. Sağlayıcının yetkisini tamamen kaldırmak için sağlayıcıdaki bağlı uygulamalar ekranını da kullanın. Reader’dan çıkmak bağlantıyı korur. Hesap doğrulaması kapalı yerel mod tek kullanıcı içindir.

Uzak erişim için [VPS kurulumunu](../vps/README.md#tarayıcıdan-yapay-zekâ-hesabı-bağlama) kullanın.

## VPS sürümü

İnternete açık, 7/24 kullanım ve isteğe bağlı ev GPU worker için [vps/README.md](../vps/README.md) kullanın. VPS sürümü yerel sürümün tüm okuyucu özelliklerini korur; metin işleri kalıcı bir kuyrukta VPS’nin kendi işlemcisinde veya istendiğinde evdeki GPU işçisinde çalışır.

Mevcut `local/` kitapları ve önbellekleri yerinde kalır; VPS’ye taşıma kılavuzundaki kopyalama adımları özgün veriyi silmez. GitHub Actions artık `vps/` giriş noktasını kullanır.

## EPUB görselleri ve kitap kaynakları

EPUB içindeki görsel, SVG bağlantısı, CSS arka planı ve font yolu kendi bölüm/stylesheet konumuna göre çözülür. Firebase oturumu kullanılıyorsa korumalı aynı-origin kaynaklara güncel kullanıcı token’ı eklenir; bu davranış hem yerel hem VPS modunda geçerlidir. Dış originlere kimlik bilgisi gönderilmez. Okuyucu içindeki kaynak CSS görselleri korunur; sayfa ölçümünün görünmez iframe’inde dekoratif görseller indirilmez.

### Düzen paketi ve sayfa hesabı

Yeni EPUB/HTMLZ yüklemesi arka plan üretimini başlatır; eski diskteki kitap için ilk açılış başlatır. Tek Node worker’ı bölüm metinlerini, CSS’yi ve görsel boyutlarını işler; HTTP olay döngüsü paketin üretilmesini beklemez. Paket görsel/font dosyalarının asıl byte’larını içermez. Tarayıcı bütün bölüm metinlerini mevcut düzenle ölçer; yalnız okunan alandaki EPUB görsellerini yükler. Sayfa sayısı basılı kitap numarası değildir; ekran veya font ölçüleri değişince yeniden hesaplanır.

Sayfalı EPUB/HTMLZ düzeninde yalnız görsel içeren kapsayıcıların dikey boşluğu tek yerde uygulanır; büyük görselin kapsayıcısı boş ek sayfalara taşmaz. Açıklama/telif satırını sonraki bağımsız görsele bağlayan kural kaldırılır; kısa açıklama gereksiz yere parçalanmaz. Kaydırmalı düzen korunur. Ortak `reader-core/book-resources.js` ve `reader-core/epub-pagination.js` aynı kuralları sayfa ölçümünde de uygular; eski tarayıcı sayfa haritası yeni düzen anahtarıyla yeniden hesaplanır, kitabı tekrar yüklemek gerekmez. Local ve VPS’de aynıdır.

İki büyük görsel arasındaki metin tek başına seyrek bir sayfa oluşturuyorsa, metnin gerçek yüksekliği ölçülür. Sayfa yüksekliğinin en fazla %25'ini kaplayan metin, önceki veya sonraki görsel en fazla %25 küçültülerek birlikte sığdırılabiliyorsa aynı sayfaya alınır; daha az küçültme gereken taraf seçilir. Açıklama, telif ve düz içerik aynı kurala tabidir; metin sırası, font boyutu ve görsel oranı korunur. Uzun metin, zaten bir görselle aynı sayfada olan metin ve zorunlu sayfa kırımları korunur. Ölçümler bölüm/düzen başına tek toplu geçişle yapılır; plan sayfa haritasıyla saklanır, sayfa çevirirken veya aynı düzenle yeniden açarken tekrar ölçülmez.

Kimlik doğrulamalı `GET /api/books/:id/layout`, hazırlanırken `202 {status:'pending'|'processing',sourceVersion}`, hazırken `200` ZIP ve `X-Reader-Source-Version`, üretim başarısızsa `422 {status:'failed',sourceVersion,error}` döndürür. Dosya/üretici sürümü değişmedikçe başarısız arşiv kendiliğinden tekrar işlenmez. Hazır paket `DATA_DIR/layout-cache/<bookId>/<sourceVersion>/` altında yeniden başlatmada kullanılır; kaynak değişikliği ve kitap silme ilgili cache’i iptal eder. Bu dizin kişisel veridir ve Git’e dahil edilmez.

### Sekmelik yükleme kuyruğu

Okuyucunun üst menüsünü açıp `+` ile kitap seçin. Seçili dosyalar sırayla yüklenir; yeni seçim mevcut kuyruğa eklenir. Hazırlama/sonlandırma aşaması belirsiz, aktarım aşaması gerçek byte yüzdesidir; `%100` ancak kitap kaydı tamamlanınca gösterilir. Sayfa çevirebilir, başka kitaba geçebilir ve ayar değiştirebilirsiniz; tamamlanma yalnız kütüphaneyi yeniler, okuyucuyu sıfırlamaz.

Hatalı iş sonraki kitabı durdurmaz; daire üzerinden yeniden deneme/listeden kaldırma kullanılabilir. Bekleyen veya çalışan iş varsa sekme kapatma/yenilemede tarayıcı uyarısı açılır; uyarı geçilip sekme kapanırsa kuyruk geri getirilmez. Tamamlanmış kitaplar diskte kalır. Oturum değiştirme/çıkış eski hesabın bekleyen işlerini iptal eder.

### Kitap içi linklerden geri dönüş

PDF’nin metnindeki/kaynak görüntüsündeki linkler, içindekiler ve EPUB/HTMLZ kitap içi bağlantıları için ayrıldığınız okuma konumu saklanır. Sağ alttaki düğmelerin üstünde **Okuduğun yere dön · Sayfa N** beş saniye görünür; süre dolunca düğmenin tamamı gizlenir. Dönüş, **Ayarlar → Link öncesi konuma dön** üzerinden erişilebilir kalır. Art arda linkler ters sırayla geri alınır; normal sayfa çevirme dönüş geçmişini silmez. Metin konumu güncel ekran/font düzeninde geri bulunur; kaydırmalı okumada sayfa içi konum korunur.

Geçmiş açık kitap oturumuna aittir; kütüphaneye dönüş, kitap/hesap değişimi veya sekme yenileme geçmişi temizler. Aynı ortak modül Local ve VPS’de kullanılır.

## PDF ve metin

PDF dosyasını **Yeni Kitap Ekle** ile yükleyin. Orijinal sayfa tarayıcıda PDF.js ile doğrudan PDF kaynağından çizilir. Yakınlaştırma düğmeleriyle %500'e kadar büyütebilir, sayfaya sığdırabilir ve görüntüyü kaydırabilirsiniz. Görünen alan cihaz piksel oranında yeniden çizilir; her çizim parçası en fazla 1024 × 1024 fiziksel pikseldir. Kaynak PDF taranmış bir fotoğrafsa renderer kaybolmuş ayrıntıları geri getiremez.

**Sığdır** bütün kaynak sayfayı görünür alana sığdırır; yanındaki **Doldur** sütun genişliğini kullanır ve ekran/ayırıcı değişince yeniden ölçülür. Metin tarafını kaydırınca büyütülmüş PDF aynı sayfanın başlangıç/orta/son oranını izler; paragrafla birebir eşleştirme değildir. PDF’yi elle kaydırmak metni hareket ettirmez; eşzamanlama sonraki metin kaydırmasında devam eder.

Kaynak PDF’yi yatayda ortalama/sağa kaydırma oranı sonraki ve önceki sayfalarda korunur; farklı sayfa/sütun genişliği aynı oranı kullanır. Bu tercih açık kitap oturumuna aittir. Sayfalı mod ekranın üstünden altına uzanır; yan koyu alanlar kalır, en sağdaki okuyucu scrollbar’ı gizlenir ama kaydırma çalışır.

Kaynak PDF üzerinde tarayıcının doğal fare seçimi/sözcüğe çift tıklaması, **Ctrl/Cmd+C** ve sağ tık menüsündeki **Kopyala** kullanılabilir; ayrı Kopyala düğmesi yoktur. PDF alanı odaktayken **Ctrl/Cmd+A** yalnız kaynak sayfanın metnini seçer. PDF.js `TextLayer` kapalı, `aria-hidden` Shadow DOM içinde tutulur: kaynak viewport’un light-DOM metni boş kalır ve erişilebilirlik ağacı ikinci kitap metni içermez. Metinli PDF’nin görünmez metni de aynı yolla, kelimesi kelimesine kaynak harflerin üstünde seçilir.

**Ayarlar → PDF Görünümü** üç düzen sunar: **Yalnız metin**, **Metin sağda + PDF solda**, **Metin solda + PDF sağda**. İki sütun arasındaki ayırıcıyı fare/dokunmayla sürükleyin; odaklanan ayırıcı sol/sağ okları, Shift ile daha büyük adımları ve Home/End sınırlarını da destekler. Görünüm ve metin genişliği tarayıcıda saklanır; sayfa geçişi ve yeniden açma oranı korur. Dar ekranda yalnız metin görünümü yatay karşılaştırma genişliğini zorlamaz.

Metin sütunu her zaman PDF’nin kendi metnidir. İtalik/oblik, font ağırlığı ve göreli boyut farkları metin parçalarıyla korunur. Kullanıcının seçtiği font, renk ve temel boyut override’ları geçerli kalır; kaynak vurgu bu seçilmiş stilin üzerine uygulanır, kaynak font zorla dayatılmaz.

PDF içindeki resimler ve vektör çizimler kaynak sayfadan kırpılır; **Yalnız metin** düzeninde de metin arasındaki kaynak konumlarına yerleştirilir. Döndürme, clipping ve maskeler PDF.js çizimiyle korunur; kapak/görsel sayfası boş metin uyarısıyla değiştirilmez. Kırpım içinde zaten görünen etiketler metinde ikinci kez yazılmaz. Metnin altında kalan dolgulu çizim o metnin harf mürekkebidir (harfleri çizim olarak kaydedilmiş PDF’ye eklenmiş metin katmanı); sayfa boyutunda taranmış görüntünün üstünde metin varsa görüntü tek resim sayılmaz, yalnız metin satırları dışındaki mürekkep kümeleri (fotoğraf, çizim) resim olur. Local/VPS bu sonucu kaynak dosyası değişince geçersizleşen `uploads/pdf/<kitap-id>/page-<N>-v15-native.*` önbelleğinde tutar.

**İçindekiler** PDF’nin yer işaretlerinden doğrudan yüklenir; alt başlıklar ve adlandırılmış/sayfa referanslı hedefler korunur. Bağlantı doğru PDF sayfasına gider. Kaynak PDF’de yer işareti kaydı yoksa bu açıkça belirtilir; uydurma bölüm listesi üretilmez.

PDF türü kapaktan değil **kitap düzeyinde** belirlenir: boş/görsel başlangıç sayfalarından sonra gelen metin de incelenir. Okunabilir metni olmayan (taranmış veya harfleri çizim olarak kaydedilmiş, örn. “Microsoft: Print To PDF” çıktısı) PDF’de Ayarlar bunu söyler ve metin üretmeyi önerir. Sınıflandırma model yüklemez veya sayfa rasterleştirmez.

### Metinsiz PDF → metinli PDF → EPUB

Sayfa sayfa OCR metni gösterme, OCR modu, OCR kuyruğu ve OCR’den EPUB kaldırıldı. Metni olmayan sayfaların metni **metin katmanı** olarak üretilir: kaynak sayfa aynen kalır, kelimesi kelimesine görünmez metin harflerin üstüne yazılır (`local/text-layer/`). Sonuç ayrı, gizli bir **metinli PDF** kitabıdır; okuyucu onu PDF’nin kendi metni yoluyla okur, seçer, sesli okur. EPUB metinli PDF’den (yoksa PDF’nin kendi metninden) yapılır.

Üç doğruluk düzeyi vardır; her işte seçilir:

| Düzey | Okuyan | Formüller | Not |
| --- | --- | --- | --- |
| **Ekonomik** (`low`) | Tesseract (işlemci; satır kırpımları); şüphelendiği satırları PP-OCR (işlemci) ikinci kez okur | Display formüller LaTeX (`Pix2Text-MFR-1.5`, işlemci, KV-cache; `Formula` /Alt + KaTeX); satır içi formüller metin satırında | İki motorun ayrıştığı satırda PP-OCR’ın okuması kalır, kelimeleri “doğrulanmadı” sayılır |
| **Dengeli** (`mid`) | PP-OCR (işlemci) dilin modeli varsa; yoksa (İbranice, Arapça, Gürcüce, Ermenice, Amharca…) Tesseract | Display formüller LaTeX (`Pix2Text-MFR-1.5`, işlemci); satır içi formüller metin satırında | VPS’in kendi işlemcisinde de çalışır |
| **En yüksek** (`high`) | Dengeli gibi | LaTeX: display ve satır içi formüller GLM-OCR (etiketli PDF, `Formula` /Alt) | CPU veya GPU. İşlemcide daha uzun sürebilir. |

Satırlar: taranmış sayfada PP-OCRv6 small’ın satır bulucusu (her betikte çalışır), vektör sayfada PDF’in kendi glif geometrisi. GLM-OCR metin okumaz: 2026-10-24 ölçümünde Japoncayı Çince biçimlerle, Ermenice ve Amharcayı %11–18 karakterle okudu (Tesseract %87–91).

**Dil:** Ekonomik/Dengeli’de Tesseract seçilen **Belge dili** ile okur; *Otomatik algıla* (varsayılan; kart menüsü de bunu kullanır) sayfalara yayılmış en uzun 16 satırı her kurulu dille okur ve en emin okuyanı seçer. Kod ve özel adlarda puanlar birbirine çok yakın olduğundan İngilizce ancak İngilizcede olmayan harfleri (ş, ä, é, Kiril, Çince…) okuyan bir dil tarafından geçilebilir (kelimelerin ≥%5’inde ya da ≥1,5 puan önde). Algılanan dile ikinci dil olarak İngilizce eklemek (`tur+eng`) ölçümde sonucu kötüleştirdi; otomatik eklenmez, elle `+` ile verilebilir. Aksanların, Kiril ve CJK karakterlerin ayrık parçaları glife birleştirilir; Liberation/DejaVu’da olmayan karakterler (CJK vb.) metinli PDF’e Tesseract’ın **GlyphLessFont**’uyla (`text-layer/fonts/GlyphLessFont.ttf`, Apache-2.0) yazılır. GLM-OCR (Dengeli’nin şüpheli satırları, En yüksek) dili kendisi tanır. Çince/Japonca/Korece karakterler kare hücrelere oturur: ayrık parçaları satıra katılır, hizalayıcıda 2–3 parçaya ucuz bölünür ve aralarındaki boşluk Tesseract’tan değil hücre adımından (≥1,15 hücre) çıkarılır (Tesseract Korecede heceleri ayrı kelime sayıyor). **Sağdan sola diller** (Arapça, İbranice, Farsça, Urduca …) sayfa sayfa Tesseract’ın kendi düzen analiziyle (psm 3, 300 dpi) okunur ve kelime kelime Tesseract’ın kutularına yerleştirilir (OCRmyPDF gibi): kelime sırası Tesseract’ın okuma sırası, kutular okuma sırasındaki komşuların arasına sıkıştırılır (Arapçada bir kutu komşularını yutabiliyor), karakterler görsel sırada yazılır, okuyucu satırı sağdan sola dizip paragrafı `dir="rtl"` gösterir. Tesseract’ın düzen analizinin atladığı satırlar (kelime kutusunun örtmediği, satır boyundaki kaynak mürekkep) ham satır olarak (psm 13) yeniden okunur. Arapça ve İbranicede her kelimeyi ikinci bir kelime okuyucusu da okur (işlemci, ONNX Runtime: PP-OCRv5 Arapça ve [Rivok/paddleocr-hebrew](https://huggingface.co/Rivok/paddleocr-hebrew) server-v6, Apache-2.0; modeller ilk kullanımda iner, 8 MB + 60 MB): iki motorun aynı okuduğu kelime doğrulanır, ayrışınca Tesseract’ın okuması kalır ve kelime “doğrulanmadı” sayılır. Tesseract’ın Arapça modellerinde Arapça virgül (،) hiç yoktur; virgülü ikinci okuyucu verir. Sentetik 14 sayfada (7 yazı tipi, vektör + tarama) Arapça karakter hatası %5–8 → %0,13–0,17, doğrulanmamış kelime Arapçada %96 → %11–13, İbranicede %98 → %0,7–1,5. Diğer sağdan sola dillerde ikinci okuyucu yoktur; GLM yoktur, En yüksek düzey önerilmez. Dikey yazılar sunulmaz.

**Motorlar (2026-10-15 ölçümü, aynı satır kırpımları):** `tessdata_fast` `tessdata_best` kadar doğru (8 dil vektör %0,74 / %0,76 karakter hatası), iki kat hızlı; güveni hatalı satırları aynı başarıyla yakalıyor. PP-OCRv6 small (RapidOCR, ONNX Runtime) Tesseract’tan 2–4 kat az hatalı (System Calls %0,31 / %1,24) ama satır puanı hatalı satırları yakalamıyor: bu yüzden tek başına değil, Tesseract’ın şüphelendiği satırlarda ikinci görüş. İki motor aynı okuduğunda sentetik sayfalarda yanlış satır yoktu (gerçek sayfada 4 Courier `l`/`1` satırı, şekil kontrolü yakalar). Uçtan uca: Ekonomik 8 dil vektör %0,72 → %0,28, tarama %0,71 → %0,37, System Calls %0,79 → %0,28; Dengeli’de GLM’e giden satır 68/79/202 → 20/25/107. GLM-OCR VPS işlemcisinde satır başına ~8 sn (PyTorch) / ~13 sn (llama.cpp Q8_0): VPS’te çalıştırılmaz. PaddlePaddle’ın kendi motoru ARM’da satır başına 0,5–1,3 sn (ONNX ile 0,06–0,1 sn).

Şüphe kuralları: Tesseract kelime güveni < 95 (PP-OCR aynı satırı birebir aynı okursa bu şüphe kalkar), şekil grubuyla çelişen glif, harf/glif sayısı uyuşmazlığı veya metinsiz mürekkep. Harf şekilleri önce kümelenir; tutarlı okunan şekillerden oluşan satırlar okunmadan çözülür (vektör sayfalar). Metin uydurulmaz; okunamayan kelime sayfa kalitesinde görünür.

- **Kuyruk sayfa bazlıdır:** Okurken **Ayarlar → Sayfaların metnini üret** ile *yalnız bu sayfa*, *sayfa aralığı* veya *tüm kitap* kuyruğa alınır; kütüphane kartındaki **Metin** menüsü tüm kitabı alır. Aynı düzey ve işleme yerindeki bekleyen istekler tek işte birleşir; çalışan işe sayfa eklenmez. Bir sayfa zaten bu düzeyde hazırsa atlanır; başka düzeyde istenirse yeniden üretilir (yükseltme). İş listesinde ilerleme, **İptal et** ve hatalı işi **Kaldır** vardır; **Metin katmanını sil** bütün metni, metinli PDF’i ve EPUB’u siler, kaynak PDF kalır.
- Biten her işin sayfa planları `uploads/pdf/<kitap-id>/text-layer-plans.json` içine eklenir; metinli PDF kaynak PDF ile bütün kayıtlı sayfalardan yeniden yazılır (sayfalar farklı düzeylerde olabilir: “Karışık”). Kaynak dosya veya hat sürümü değişince eski planlar kullanılmaz. Metinli PDF okunurken iş biterse sayfalar yeniden açılmadan yeni metni gösterir.
- **Sayfa kalitesi:** Ayarlar kitabın üretilen sayfa sayısını, düzeyini ve doğrulanan kelime oranını; geçerli sayfa için “N/M kelime doğrulanmadı” durumunu gösterir.
- Local’de işler bu bilgisayarda, VPS seçilince VPS işlemcisinde çalışır. Tesseract, PP-OCR ve GLM-OCR gereksinimleri düzeye göre değişir. Kurulu OCR motorları ayrı arka plan sürecinde çalışır. VPS kotaları ve isteğe bağlı ev işçisi için [VPS kurulumuna](../vps/README.md) bakın.
- Kitap kartındaki **Metin** menüsü: metinli PDF’i aç/indir, EPUB’u aç/indir ve tüm kitabın metnini bir düzeyde üret. Metinli PDF ve EPUB ayrı kart olarak listelenmez; PDF silinince onlar da silinir.

API (yalnız Local/VPS; istekler metinli PDF’in kendisi üzerinden de yapılabilir, kaynak PDF’ye uygulanır):

- `GET /api/books/:id/pdf` → `{totalPages,sourceVersion,textLayer:'native'|'scanned'}`; `GET /api/books/:id/pdf/pages/:page` sayfanın kendi metnini `blocks` (metin, görsel, formül) olarak döndürür.
- `GET /api/books/:id/text-layer` → `{jobs, edition, capabilities:{places,mode,languages:[{code,name}]}, source, epub}`; metinli PDF’in `textLayer.languages` ve sayfa kalitesindeki `language` kullanılan Tesseract dilidir.
- `POST /api/books/:id/text-layer` `{tier:'low'|'mid'|'high', pages:'all'|'3'|'2-5'|[...], place?:'vps'|'compute', language?:'auto'|'tur'|'tur+eng', regenerate?}` (adı verilen dil, Tesseract burada çalışacaksa kurulu olmalıdır, yoksa `400`; ev işçisi kendi kurulu dillerini sınar. Dil verilmeyen istekte bu düzeyde hazır sayfa atlanır; adı verilen dilde yalnız o dilde okunmuş sayfa atlanır) → `202 {job, jobs, edition, skippedPages}`; bütün sayfalar zaten hazırsa `200` ve `job:null`.
- `DELETE /api/books/:id/text-layer/jobs/:jobId` (veya bütün işler için `/jobs`) işi iptal eder; `DELETE /api/books/:id/text-layer` metni, metinli PDF’i ve EPUB’u siler.
- `POST /api/books/:id/epub` güncel EPUB kaydını döndürür (`editionKind:'epub'`, `editionPages:{text,total}`); kaynak değişmedikçe yeniden üretilmez.

Komut satırı (ev işçisi de bunu kullanır): `node local/text-layer/cli.mjs girdi.pdf çıktı.pdf --tier=low|mid|high [--lang=auto|tur|tur+eng] [--pages=1-3,7] [--plan]`; `--plan` ile çıktı `{plan, report}` JSON’udur (`report.language`: istenen ve kullanılan dil, algılama puanları).

Tesseract: Windows’ta kullanıcı kurulumu (`%LOCALAPPDATA%\Programs\Tesseract-OCR`) veya PATH; başka yer için `TESSERACT_EXE`. Windows kurulumu varsayılan olarak yalnız İngilizce getirir: belgelerinizin dillerinin `tessdata_fast` modellerini (`https://github.com/tesseract-ocr/tessdata_fast/raw/main/<kod>.traineddata`; örn. `eng`, `tur`, `deu`, `chi_sim`, `ara`) bir klasöre koyup `TESSDATA_DIR` ile gösterin; `TESSERACT_LANGUAGES=eng,tur` sunulan dilleri sınırlar. Kurulu diller sunucu başında bir kez okunur.

### GPU kullanımı

GLM-OCR ve düzen modeli `OCR_DEVICE=auto` ile kullanılabilir CUDA GPU'yu, yoksa CPU'yu seçer. CUDA yolunda BF16/SDPA, CPU yolunda FP32/SDPA kullanılır; CPU iş parçacığı sayısı en fazla dörttür. `cuda` GPU'yu zorunlu kılar; `cpu` GPU kullanımını kapatır. Toplu okuma boyutu `TEXT_LAYER_BATCH` (CUDA 64, CPU 8). CUDA'da GLM-OCR'ın GPU'da tutabileceği bellek `OCR_GPU_MEMORY_GB` (varsayılan 6; kartın belleği ya da fazlası sınırsız); sığmayan toplu okuma ikiye bölünür. Düzen modeli CPU’da 4 iş parçacığıyla sayfa başına ~0,85 sn (CUDA ~0,05 sn) ölçüldü.

```powershell
$env:OCR_DEVICE = "cuda"
npm start
```

Ortak model süreci `local/document-ocr-worker.py` yalnız metin katmanı işlemlerini yapar (`detect`, `lines`, `formulas`, `cpu_formulas`, `second`).

### EPUB görsel, PDF vurgu ve içindekiler regresyonları

Gerçek Firebase oturumuyla bağımsız local ve VPS giriş noktalarında ReZero 28 kapağı yüklendi; token’lı EPUB görseli 200, kimliksiz aynı kaynak 401 döndürdü. Sapiens’in bölüm içindeki `f079-01.jpg` görseli de korumalı kaynaktan çizildi. Circe’nin 36 yer işareti yüklendi; 9. sayfadaki italik sözcükler kullanıcı fontuyla korundu. İç içe PDF yer işaretinden 3. sayfaya geçiş ve kullanıcının Inter / 32 px / özel renk seçimine rağmen italik-kalın vurgunun korunması gerçek tarayıcıda kontrol edildi. Ortak davranış testlerinin 60’ı geçti.

### Regresyon kontrolü

Deponun kökünde `npm --prefix local test` ile Node testleri çalışır. `READER_TEST_BROWSER_EXECUTABLE=/usr/bin/google-chrome npm --prefix local run test:reader` Local, VPS ve eklentiyi gerçek Chromium’da açar. `npm --prefix local run check` iki grubu da çalıştırır.

Okuyucu testleri loopback üzerinde geçici kütüphaneler ve `tests/fixtures/` altındaki küçük PDF’lerle çalışır. PDF açılışı ve tipografisi, EPUB sayfalaması, kaynak görselleri, arama, ayraç, sayfa konumu, gerçek dosya yükleme, sesli okuma ve VPS işçi kuyruğu bu testlerle doğrulanır. Sunucuya kurulumda `npm --prefix local ci --omit=dev` kullanılır.
