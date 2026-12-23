# VPS okuyucu — Ubuntu / Oracle Cloud

VPS sürümü `../local/server.js` ve aynı istemciyi kullanır: kitap yükleme/silme, kütüphane, EPUB kaynakları, PDF görüntüleme, okuma konumu ve tarayıcı TTS özellikleri ayrı bir uygulamada yeniden yazılmaz. Metni olmayan PDF sayfalarının metni (metinsiz PDF → metinli PDF → EPUB) VPS’nin kendi işlemcisinde veya isteğe bağlı ev GPU işçisinde üretilir.

## Kurulum

Sunucu Node.js 24 veya Node.js 22.19 ve üstü 22.x sürümü kullanır. VPS üzerinde OCR işlemcide çalışır. İsteğe bağlı NVIDIA CUDA BF16 işçisi başka bir bilgisayarda çalışır ve yalnız kullanıcı o yeri seçince devreye girer.

Depo kökünden (Windows PowerShell ve Linux'ta aynı npm komutları):

```sh
npm --prefix local ci --omit=dev
npm --prefix frontend ci && npm --prefix frontend run build
npm --prefix vps run ocr:setup
npm --prefix vps start
```

`ocr:setup` için `uv` PATH üzerinde bulunmalıdır. Kurulum CPU PyTorch paketini, GLM-OCR ve düzen modelini `local/.venv-ocr` içine kurar (Dengeli/En yüksek düzey ve Ekonomik’te düzen bilgisi için). Zaten çalışan bu ortamı yeniden oluşturmanız gerekmez. Windows'ta Python yolu `local/.venv-ocr/Scripts/python.exe`, Linux'ta `local/.venv-ocr/bin/python` olur. Bağımlılıklar yalnızca `local/node_modules` içine kurulur; kopya npm bağımlılık ağacı veya kaynak kod düzenlemesi gerekmez. Aynı kurulumun kısayolu `npm --prefix vps run deps` komutudur.

Linux sunucuda (systemd, ayrı `reader` servis kullanıcısı) iki kurulum tuzağı vardır:

- **`ocr:setup` GLM-OCR'ı indirip belleğe yükler.** Paketleri kurduktan sonra son adımda `prepare()` çağrılır; bu, En yüksek düzeyin GLM-OCR modelini ve düzen modelini yükler. 4 GB RAM'li bir sunucuda bu adım belleği zorlar. Yalnız Ekonomik ve Dengeli gerekiyorsa `ocr:setup`'ın kurulum adımlarını elle çalıştırıp `prepare()` adımını atlayın. Düzen ve PP-OCR modelleri ilk kullanımda iner.
- **`uv` Python'u çalıştıran kullanıcının ev klasörüne kurar.** `sudo` ile kurulumda Python `/root/.local/share/uv/python` altına iner ve `.venv-ocr/bin/python` oraya bağlanır; `reader` kullanıcısı bu yolu okuyamaz. `UV_PYTHON_INSTALL_DIR` ile herkesin okuyabildiği bir yer seçin:

```sh
cd /opt/reader/app/local
export UV_PYTHON_INSTALL_DIR=/opt/reader/python UV_CACHE_DIR=/var/cache/reader-uv
sudo -E uv venv --python 3.12.14 --allow-existing .venv-ocr
sudo -E uv pip install --python .venv-ocr/bin/python --index-url https://download.pytorch.org/whl/cpu -r document-ocr-cpu-requirements.txt
sudo -E uv pip install --python .venv-ocr/bin/python -r document-ocr-requirements.txt
sudo -u reader .venv-ocr/bin/python -c "import torch, rapidocr; print(torch.__version__)"
```

`install-release.sh` `.venv-ocr` klasörünü sürümden sürüme taşır; `/opt/reader/python` sürüm dizininin dışında kalır.

Ekonomik düzey (ve ev işçisindeki Dengeli) Tesseract ister. Ubuntu’da sistem paketini kurun ve belgelerinizin dillerinin `tessdata_fast` modellerini ayrı bir klasöre koyun (ev işçisinin Kurulum’u aynı kümeyi indirir). `tessdata_fast` test sayfalarımızda `tessdata_best` kadar doğru ve iki kat hızlıydı:

```sh
sudo apt install tesseract-ocr
sudo mkdir -p /opt/tessdata_fast
for l in eng tur deu fra spa ita por rus chi_sim jpn kor ara heb; do
  sudo curl -fL -o /opt/tessdata_fast/$l.traineddata https://github.com/tesseract-ocr/tessdata_fast/raw/main/$l.traineddata
done
```

Ardından `vps/.env` içine `TESSDATA_DIR=/opt/tessdata_fast` yazın ve servisi yeniden başlatın (kurulu diller süreç başında bir kez okunur). Tesseract yoksa Ekonomik düzey arayüzde kapalı görünür.

OCR ortamı kuruluysa **Dengeli** ve **En yüksek** VPS işlemcisinde de çalışır. VPS, işleri birer birer düşük öncelikli bir süreçte yürütür. OCR modelleri iş bittiğinde bellekten çıkar. **Bilgisayarım** açıkça seçildiğinde iş ev işçisine gider. En yüksek düzeydeki GLM-OCR işlemcide zaman alabilir. Önceki 1 GB ARM ölçümünde PyTorch FP32 ile satır başına yaklaşık 8 saniye gözlendi.

Okuyucunun “Belge dili” seçimi bu klasördeki dilleri listeler. **Otomatik algıla** (varsayılan), sayfalara yayılmış en uzun 16 satırı her kurulu dille okur; en emin okuyan dil seçilir, ama İngilizceyi ancak İngilizcede olmayan kendi harflerini (ş, ä, é, Kiril, Çince…) okuyarak geçebilir. Dil sayısı algılama süresini doğrusal artırır (`tessdata_best` ve 2 süreçle 9 dil ~15 sn ölçüldü; `tessdata_fast` ve 4 süreçle bunun yaklaşık dörtte biri). Yalnız gerekli dilleri kurun veya `TESSERACT_LANGUAGES=eng,tur` ile sınırlayın. Sağdan sola diller (Arapça, İbranice …) sayfa sayfa Tesseract’ın kendi düzen analiziyle okunup kelime kutularına yerleştirilir; Arapça ve İbranice kelimeleri ikinci bir kelime okuyucusu (ONNX, `local/.venv-ocr`; modeller ilk kullanımda `~/.cache` altına iner, 8 MB + 60 MB) doğrular; bu işlemcide kelime başına 15,5 / 28,5 ms ölçüldü. Dikey yazılar (`*_vert`) listelenmez.

Önce `vps/.env.example` dosyasını `vps/.env` (veya systemd kurulumunda `/etc/reader/reader.env`) olarak kopyalayın ve Firebase web uygulaması ayarlarını girin. `.env`, sunucuyu hangi klasörden başlatırsanız başlatın okunur (`READER_ENV_FILE` ile de gösterilebilir). Mevcut `local/firebase-config.js` yedek yapılandırması da desteklenir; Firebase olmayan VPS yapılandırması anonim bir genel kütüphaneye dönüşmez, açıklayıcı 503 hatası verir.

| Değişken | Varsayılan / kullanım |
| --- | --- |
| `HOST`, `PORT` | Yeni kurulumda `127.0.0.1`, `3000`; doğrudan mevcut genel erişim için `HOST=0.0.0.0` |
| `DATA_DIR` | `vps/` veya `/var/lib/reader`; bağımsız `uploads/`, `reader.db` (kitaplar, hesaplar), `text_layer_jobs (reader.db)`, `layout-cache/` |
| `READER_ENV_FILE` | `vps/.env`; isteğe bağlı başka env dosyası (ör. `/etc/reader/reader.env`) |
| `OCR_PYTHON` | Mevcut ortak `local/.venv-ocr` Python yolu (yoksa/kapalıysa VPS metin işçisi başlamaz) |
| `OCR_REQUEST_TIMEOUT_MS` | `1800000` (30 dakika); tek belge işçisi çağrısının en uzun süresi |
| `OCR_LEASE_SECONDS` | `300`, en az 30 saniye; ev işçisi ilerleme bildirerek lease yeniler |
| `TESSERACT_EXE`, `TESSDATA_DIR` | Boş: PATH’teki `tesseract` ve kendi modelleri; `TESSDATA_DIR` `tessdata_fast` klasörünü gösterir |
| `OCR_CPU_THREADS` | Varsayılan kullanılabilir çekirdeklerin üçte biri, aşağı yuvarlanır ve en az 1 olur. Ayarlanan değer en fazla çekirdeklerin yarısına çıkar (`local/text-layer-process.js` `vpsEnvironment`). 2 çekirdekli sunucuda (ör. Azure B2s) `OCR_CPU_THREADS=2` yazılsa da OCR fiilen **1** iş parçacığıyla çalışır; `TESSERACT_PROCESSES` ve `OMP/MKL/OPENBLAS_NUM_THREADS` de 1 olur. |
| `TESSERACT_PROCESSES` | VPS’te varsayılan ve üst sınır `OCR_CPU_THREADS`. Daha az süreç kullanılabilir. |
| `TEXT_LAYER_BATCH` | İşlemcide 8, CUDA'da 64. Yalnız GLM-OCR'ın satır/formül kırpımlarını kaç tanesinin birlikte okuyacağını belirler (`document-ocr-worker.py` `read_crops`). Dengeli (PP-OCR) ve Ekonomik (Tesseract) düzeylerini etkilemez. |
| `TESSERACT_LANGUAGES` | Boş: kurulu bütün diller; `eng,tur` gibi liste sunulan ve otomatik algılamada denenen dilleri sınırlar |
| `WORKER_SECRET` | Boşsa bilgisayar modu kapalı; en az 32 karakter rastgele gizli değer |
| `FIREBASE_*` | `.env.example` içindeki mevcut Firebase projesi/istemci ayarları |
| `DISABLE_AUTH` | `false`; yalnızca izole loopback denemesi için `true` |
| `ADMIN_UIDS`, `ADMIN_EMAILS` | Boş; `/admin` yönetim paneline girebilecek hesaplar (virgülle ayrılmış Firebase UID veya kayıtlı e-posta) |
| `FIREBASE_SERVICE_ACCOUNT_FILE` | Boş; `/admin` Firebase Auth kullanıcı yönetimi için depo dışındaki hizmet hesabı anahtarının (JSON) mutlak yolu ([aşağıda](#firebase-kullanıcı-yönetimi-isteğe-bağlı)) |

Rastgele işçi gizli değeri üretin:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Bu değeri yalnızca VPS ve `compute/` işçisinin özel env dosyalarında tutun. URL'ye, istemci Firebase ayarlarına, HTML'e veya loglara koymayın. İşçi **HTTPS** adresine veya kimliği doğrulanmış bir **SSH tüneli içindeki loopback HTTP** adresine dışarı doğru bağlanır; ev bilgisayarında port açma veya yönlendirme gerekmez. Genel ağda düz HTTP üzerinden gizli değer göndermeyin. Gizli değerin bulunmaması VPS işlemcisindeki metin işlerini engellemez; “Bilgisayarım” seçimi gerekli ayarı bildiren 503 yanıtı verir.

## Yönetim paneli (`/admin`)

VPS kitapları ve önbellekleri kendi diskinde tuttuğu için yönetim sayfası `/admin` yolundadır (`https://<vps-adresi>/admin` veya doğrudan erişimde `http://<VPS-IP>:3000/admin`).

1. Sunucu env dosyasına (`/etc/reader/reader.env` veya `vps/.env`) kendi hesabınızı ekleyin ve servisi yeniden başlatın:
   ```dotenv
   ADMIN_EMAILS=sizin@eposta.adresiniz
   # veya en güvenlisi, /admin sayfasının gösterdiği hesap kimliği:
   ADMIN_UIDS=<firebase-uid>
   ```
   ```sh
   sudo systemctl restart reader.service
   ```
   `ADMIN_EMAILS` yalnız zaten sizin olan (kayıtlı) bir e-posta için kullanılmalıdır. Yönetici olmayan bir hesap `/admin` açtığında kendi UID'sini ve eklenecek satırı görür.
2. Okuyucuda bu hesapla giriş yaptıysanız kütüphane başlığında **Yönetim** bağlantısı çıkar; sayfa kendi giriş formuyla da açılır.

Panel şunları gösterir: kitapların kullandığı toplam alan (kitap dosyaları, PDF sayfa ve metin planı önbelleği, sayfa düzeni önbelleği ayrı ayrı), diskte boş alan, hesap ve kitap sayıları, VPS işlemcisi ile bilgisayar metin kuyruğunun bekleyen/işlenen/hatalı sayfaları. Hesap tablosu her hesabın e-postasını, UID'sini, kitap sayısını, kullandığı alanı (GB/MB), son görülme zamanını ve durumunu listeler; **Kitaplar** ile hesabın kitapları boyutları, ilerlemesi, son okunduğu cihaz ve cihaz ayarı kayıtlarıyla açılır, tek kitap silinebilir.

- **Erişimi kapat / aç:** Hesap bu sunucuya giremez (403); kitapları silinmez.
- **Sil:** Onay için hesabın e-postası yazılır. Hesabın bu sunucudaki bütün kitapları (metinli PDF ve EPUB’ları dahil), PDF ve sayfa düzeni önbellekleri, okuma konumları, ayraçları ve cihaz ayarları silinir; hesap kapatılır (yeniden açılınca boş kütüphaneyle başlar). Kendi yönetici hesabınız silinemez/kapatılamaz.
- Firebase oturum hesabının kendisi (e-posta/şifre kaydı) yalnız sunucuya Firebase yönetici anahtarı verildiyse **Sil** ile birlikte silinir (aşağıda); yoksa Firebase Console → Authentication'dan silinir ve panel bunu tek satırla söyler.
- Hesaplar `DATA_DIR/reader.db` içinde tutulur (e-posta, ilk/son görülme, kapalı durumu, cihaz ayarları). Parola veya token içermez; yedeklerinize ekleyin. Eski, sahibi kaydedilmemiş kitaplar “Sahipsiz (eski) kitaplar” satırında görünür.

### Firebase kullanıcı yönetimi (isteğe bağlı)

Sunucuya ayrı ve en az yetkili bir Google Cloud hizmet hesabı anahtarı verilirse panelde **Firebase kullanıcıları** bölümü açılır: projenin bütün Firebase Authentication hesapları (e-posta, UID, oluşturma, son giriş, giriş yolu, durum ve bu sunucudaki kitapları), tam e-posta adresi veya UID ile arama (Firebase önek araması yapmaz), **Devre dışı bırak / Etkinleştir**, **Oturumları kapat** (refresh token'ları iptal eder) ve **Sil** (yukarıdaki silme + Firebase hesabının silinmesi). Anahtar yoksa panel eskisi gibi çalışır.

Devre dışı bırakılan veya oturumları kapatılan hesap yeni oturum açamaz, ama elindeki ID token'ı en çok bir saat daha geçerlidir (VPS token'ı kendisi doğrular). Bu sunucudan hemen çıkarmak için **Erişimi kapat** kullanın. Kendi yönetici hesabınız devre dışı bırakılamaz ve silinemez.

**Varsayılan `firebase-adminsdk-…` hizmet hesabının anahtarını kullanmayın:** o hesap projedeki her şeye yetkilidir. Yalnız bu panel için Auth yetkili ayrı hesap açın:

1. Google Cloud Console → **IAM ve Yönetici → Hizmet hesapları** → Firebase projesini seçin → **Hizmet hesabını oluştur**, örneğin `reader-vps-admin`.
2. Yalnız **Firebase Authentication Admin** (`roles/firebaseauth.admin`) rolünü verin (yalnız görmek için `roles/firebaseauth.viewer`).
3. Hizmet hesabı → **Anahtarlar → Anahtar ekle → Yeni anahtar oluştur → JSON**. İnen dosyayı VPS'e depo dışına kopyalayın (ör. `/etc/reader/firebase-service-account.json`, `chmod 600` ve servis kullanıcısının okuyabileceği izinle) ve bilgisayarınızdan silin.

`gcloud` ile:

```sh
PROJECT=<firebase-project-id>
SA=reader-vps-admin@$PROJECT.iam.gserviceaccount.com
gcloud iam service-accounts create reader-vps-admin --project=$PROJECT --display-name="Reader VPS yönetim paneli"
gcloud projects add-iam-policy-binding $PROJECT --member=serviceAccount:$SA --role=roles/firebaseauth.admin
gcloud iam service-accounts keys create reader-vps-admin.json --iam-account=$SA
```

Sunucu env dosyasına ekleyip servisi yeniden başlatın:

```dotenv
FIREBASE_SERVICE_ACCOUNT_FILE=/etc/reader/firebase-service-account.json
```

```sh
sudo systemctl restart reader.service
```

Anahtarın projesi `FIREBASE_PROJECT_ID` ile aynı olmalıdır (değilse panel söyler). `firebase-admin` paketi isteğe bağlı bağımlılıktır, `npm --prefix local ci` ile kurulur ve yalnız anahtar ayarlıyken, ilk istekte yüklenir. Anahtar ve Google erişim token'ları tarayıcıya, API yanıtlarına veya loglara gitmez; anahtarı depoya koymayın (`.gitignore` `*service-account*.json` ve `*adminsdk*.json` dosyalarını dışarıda tutar). Anahtarı yenilemek için yeni anahtar oluşturup dosyayı değiştirin, servisi yeniden başlatın ve eskisini **Hizmet hesapları → Anahtarlar**'dan silin.

## Cihaz ayarları, ayraç ve hesaba bağlı konum

- Yazı boyutu, renk, tema, yazı tipi, satır aralığı, sayfa genişliği, kenar boşluğu ve okuma modu veritabanında değil doğrudan tarayıcı çerezlerinde (`reader_settings` / `reader_defaults`) saklanır. Telefon 17 px, tablet 20 px, bilgisayar 24 px varsayımlarıyla başlar. **Ayarlar → “… için varsayılan yap”** bu tarayıcının `reader_defaults` çerezini kaydeder.
- **Ayraç:** Üst çubuktaki ayraç düğmesi veya **B** tuşu → **Cümleye ayraç koy** → devam edilecek cümleye dokunun. Ayraç, cümlenin kaynaktaki karakter konumuyla saklanır ve okuma konumu olur; kitap başka cihazda açılınca o cümle okuma çizgisinde/sayfasında açılır ve vurgulanır.
- Okuma konumu revizyonludur: her cihaz gördüğü son revizyonun üzerine yazar. Başka cihazda daha ileri okunduğunu görmemiş (geride kalmış) bir cihaz, sayfa çevirerek veya kaydırarak konumu geri alamaz; açılıp kapatılmak hiçbir şey yazmaz. İçindekiler, sayfaya git, link ve ayraca gitme açık tercihtir ve kaydedilir. Sekme yeniden görünür olunca başka cihazın yeni konumuna geçilir (“Geri al” ile dönülebilir).

## GitHub Actions ile dağıtım

> Aşağıdaki otomatik dağıtım özel geliştirme deposunda çalışır. Bu herkese açık kopyada iş akışı yalnız elle (`workflow_dispatch`) başlatılabilir ve sunucu sırları tanımlı değildir.

GitHub Actions’taki **Deploy Reader VPS** iş akışı (`.github/workflows/deploy.yml`) `main` dalına yapılan her push’ta otomatik olarak (ve istendiğinde elle `workflow_dispatch` ile) başlatılır. Actions sırları (`VPS_HOST`, `VPS_USER`, `VPS_PORT`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`) üzerinden `git archive` ile temiz sürüm paketi VPS’ye aktarılır, `npm --prefix local ci --omit=dev` çalıştırılır, arayüz `npm --prefix frontend ci && npm --prefix frontend run build` ile sunucuda derlenir (`frontend/node_modules` ardından silinir, yalnız `frontend/dist` kalır) ve `vps/install-release.sh` ile `/opt/reader/app` atomik olarak güncellenir:

- İsteğe bağlı QMD, npm 11 kurulumunda atlanmışsa `/opt/reader/qmd-runtime` altında ayrı npm projesinde `@tobilu/qmd` (kilit dosyasındaki sürüm) kurulabilir. `allowScripts` alanında `node-llama-cpp` ve `better-sqlite3` kurulum betiklerine izin verilir. Bu dizindeki QMD paketi, sürüm paketinde eksikse `install-release.sh` tarafından `local/node_modules/@tobilu/qmd` yoluna bağlanır. Modeller servis kullanıcısının önbelleğinde kalır. Hibrit arama seçimi kullanıcıya özeldir.

- Güncelleme öncesi `/var/backups/reader/` altına `VACUUM INTO` ile çevrimiçi `reader.db` yedeği alır.
- Sunucuda kurulan ve sürüm paketinde olmayan `/opt/reader/app/local/.venv-ocr` (OCR ortamı) ve `local/.tools` (`npm --prefix local run ai:setup` ile kurulan `agy`) yeni sürüme taşınır, geri almada eski sürüme döner; `local/firebase-config.js` korunur. Bunlar yeniden kurulmaz.
- Sürümde `frontend/dist/index.html` yoksa betik çalışan sürüme dokunmadan durur.
- `systemd` (`reader.service`) yeniden başlatıldıktan sonra yerel `127.0.0.1:$PORT/api/books` kontrolünün `401` döndüğünü doğrular; geçemezse önceki sürümü geri yükler.
- Tek Node süreci kullanın: JSON kuyruk ve SQLite yazıcı tek sunucu süreci tarafından yönetilir.
- Paketi Windows klonundan elle gönderirken `git -c core.autocrlf=false archive …` kullanın: `core.autocrlf=true` iken `git archive` dosyaları CRLF yazar ve `install-release.sh` `set: pipefail: invalid option name` ile durur.

Alternatif olarak manuel PM2 çalıştırması için:

```sh
npm --prefix local ci --omit=dev
pm2 startOrReload vps/ecosystem.config.cjs --update-env
pm2 save
```

Veritabanını çevrimiçi yedeklemek için `node local/library-store.js --backup <DATA_DIR>` (`VACUUM INTO`) kullanılır.

## Ortak okuyucu, düzen cache ve yükleme

EPUB/HTMLZ dosyaları VPS diskinde kalır. Yeni yükleme veya eski kitabın ilk açılması, tek arka plan Node worker’ında küçük bir düzen paketi üretir; tarayıcıdan arşivin tamamını tekrar yüklemek gerekmez. Paket metin/CSS ve görsel ölçülerini içerir; resim/font byte’larını içermez. Mevcut ekran, kullanıcı fontu ve kenar boşluklarıyla bütün kitabın sayfa sayısı tarayıcıda ölçülür; sayfa hesabı diğer bölümlerin büyük resimlerini indirmez.

Hazır paket `DATA_DIR/layout-cache/<bookId>/<sourceVersion>/` altında saklanır ve sunucu yeniden başlatıldığında kullanılır. Kaynak dosyası veya üretici değişince eski cache iptal edilir; kitap silme bekleyen üretimi ve ilgili cache’i kaldırır. Dosyaları yeniden yükleme veya kütüphaneyi taşıma adımı gerekmez. Bu kuyruk metin kuyruğundan ayrıdır.

Local ve VPS aynı PDF yer işareti/tipografi, üç PDF düzeni, döşemeli kaynak viewer ve ayırıcı davranışını kullanır. Kullanıcı font/renk/boyut seçimi EPUB’de de kaynak CSS’ye üstün gelir; italik/kalın/göreli boyutlar korunur. Okuyucunun üst menüsündeki `+` çoklu/tekrarlı dosya seçimini sekmelik kuyruğa ekler. Küçük yüzde dairesi gerçek kitap adını gösterir; kitap/sayfa değiştirmek ve ayar kullanmak yüklemeyi durdurmaz. Sekme kapanınca bekleyen dosyalar geri getirilmez; tamamlanmış kitaplar VPS’de kalır. Bekleyen işte tarayıcı kapatma/yenileme uyarısı verir; çıkış/hesap değişimi eski hesabın işlerini iptal eder.

PDF resimleri ve vektör çizimleri kaynak koordinatlarına göre metin arasına yerleştirilir; yalnız görsel içeren sayfa boş kalmaz. Ortak çıkarıcı PDF.js’in kaynak çizimini kullanır; döndürme, clipping ve maskeler korunur. `uploads/pdf/<bookId>/page-N-v15-native*.png` ve ayrı native JSON önbelleği kaynak boyutu/zamanıyla doğrulanır. Oluşturulan native görseller de kitap sahibinin kimlik doğrulamasıyla sunulur; kitapları yeniden yüklemek gerekmez.

Kaynak viewer’da **Sığdır** tam sayfayı, **Doldur** değişen sütun genişliğini kullanır. Metin kaydırması büyütülmüş PDF’yi aynı sayfanın okuma oranına göre izletir; kaynakta elle kaydırma metni oynatmaz. Yatay merkez/sağ konumun oranı kitap oturumu boyunca sonraki/önceki sayfalarda korunur. Kaynak üzerinde tarayıcının doğal fare seçimi, sözcüğe çift tıklama, **Ctrl/Cmd+A/C** ve sağ tık menüsündeki **Kopyala** kullanılır; ayrı Kopyala düğmesi yoktur. PDF.js `TextLayer` kapalı, `aria-hidden` Shadow DOM içindedir: light-DOM kaynak metni boş, erişilebilirlik ağacında kitap metni tek kopyadır. Metinli PDF’nin görünmez metni kelimesi kelimesine kaynak harflerin üstünde seçilir; okuyucudaki formüller LaTeX olarak kopyalanır. Sayfalı mod tam ekran yüksekliğini kullanır; koyu yan alanlar kalır, en sağdaki scrollbar görünmez ama kaydırma çalışır.



## Metin kuyruğu (metinsiz PDF → metinli PDF → EPUB)

Sayfa OCR’ı (OCR modu, sayfa sayfa OCR metni, OCR kuyruğu ve OCR’den EPUB) kaldırıldı. Ayrıntılı davranış [local/README.md](../local/README.md#metinsiz-pdf--metinli-pdf--epub) içindedir; VPS farkları:

- **Ayarlar → Sayfaların metnini üret** üzerinden düzey, işleme yeri ve sayfa kapsamı seçilir. Ekonomik VPS işlemcisinde çalışır. Dengeli ve En yüksek için işin nerede çalışacağı kullanıcı seçimine bağlıdır. İşleme yeri gönderilmeyen API istekleri VPS’in kendi sırasına girer. Kapalı bir ev işçisi için açıkça gönderilen işler kuyrukta bekler.
- İşler `DATA_DIR/reader.db içindeki text_layer_jobs` tablosunda kalıcıdır. VPS yeniden başlatılınca kendi yarım işleri baştan bekler; ev işçisinin lease’i süresi dolunca geri alınır. İptal edilen işin geç gelen sonucu kabul edilmez; kaynak PDF değişince eski kaynağın bekleyen işleri düşer.
- Ev işçisi PDF’i indirir, sayfaların **planını** (görünmez metnin konumları) gönderir; metinli PDF’i VPS yazar. Planlar `uploads/pdf/<kitap-id>/text-layer-plans.json` içinde tutulur; metinli PDF kaynak PDF ve bütün kayıtlı sayfalardan yeniden yazılır.
- Metinli PDF (`<pdf>_text_<8 hex>_text.pdf`) ve EPUB (`<pdf>_epub_<8 hex>.epub`) kitap sahibinin hesabına aittir, kimlik doğrulamasıyla sunulur ve PDF silinince silinir.

## HTTP sözleşmesi

Kullanıcı uçları mevcut Firebase Bearer ID token doğrulamasını kullanır; tarayıcı görselleri/indirmeleri için mevcut kullanıcı `?token=` yöntemi korunur. VPS `/uploads/` kitap dosyaları, kapaklar ve oluşturulmuş PDF görsellerini yalnızca sahibi için sunar. Kuyruk, kütüphane JSON'u, `.env`, sunucu/Python kaynakları ve diğer npm modülleri statik olarak sunulmaz. Yerel sürümün bağımsız uploads davranışı korunur.

Korumalı EPUB görsel/SVG/CSS arka plan/font URL’leri de mevcut kullanıcı `?token=` yöntemiyle yüklenir; bölüm ve stylesheet istekleri aynı oturumun Bearer token’ını kullanır. Aynı-origin kaynaklar kapsamındadır; kitapta referans verilen dış sunucuya kimlik bilgisi gönderilmez. Kullanıcı font/renk/boyut override’ları PDF’de de korunur; kaynak italik/kalın/göreli boyut bilgisi üzerine uygulanır. PDF içindekileri kaynağın yer işaretlerinden, alt başlık ve gerçek sayfa hedefleriyle okunur.

- `GET /api/runtime-config` → `{mode:'vps',pipelineVersion:15,authEnabled}` (`pipelineVersion` PDF sayfa önbelleğinin sürümüdür).
- `GET /api/books/:id` → kitabın güncel kaydı (açılışta ve sekme yeniden görününce okunur).
- `PUT /api/books/:id/progress` gövdesi ilerleme alanları + `readerPosition.locator` `{section,char,ratio}` + `sync:{base,intent:'read'|'navigate',device}` → `{revision,updatedAt}`. Görülmemiş daha yeni bir konumun gerisine okuma (`intent:'read'`) 409 `{code:'position-conflict',position}` alır; `sync` göndermeyen eski istemciler eskisi gibi kaydeder.
- `PUT /api/books/:id/bookmark` gövdesi `{bookmark}` (tek cümle) veya `{bookmark:null}`.
- Yönetici (`ADMIN_UIDS`/`ADMIN_EMAILS`): `GET /api/admin/me`, `GET /api/admin/summary`, `GET /api/admin/accounts/:uid/books`, `DELETE /api/admin/accounts/:uid` (`?keepAccess=1` erişimi kapatmaz), `POST /api/admin/accounts/:uid/access` `{blocked}`, `DELETE /api/admin/books/:id`. Kapalı hesabın bütün kullanıcı istekleri 403 `{code:'account-disabled'}` alır.
- Yönetici, Firebase yönetimi (`FIREBASE_SERVICE_ACCOUNT_FILE` yoksa 503): `GET /api/admin/firebase/users` (`?pageToken=`; `?search=` tam e-posta veya UID) → `{users:[{uid,email,disabled,createdAt,lastSignInAt,providers}],nextPageToken}`, `POST /api/admin/firebase/users/:uid/disabled` `{disabled}`, `POST /api/admin/firebase/users/:uid/revoke`, `GET /api/admin/firebase/users/:uid/library` → `{books,storage:{files,bytes}}`. `GET /api/admin/summary` yanıtındaki `firebase` anahtarın ayarlı olup olmadığını, `DELETE /api/admin/accounts/:uid` yanıtındaki `firebase` (`null` ya da `{deleted,error?}`) Firebase hesabının silinmesini bildirir.
- `GET /api/books/:id/pdf` → `{totalPages,sourceVersion,textLayer:'native'|'scanned'}`.
- `GET /api/books/:id/layout` → hazırlanırken 202 `{status:'pending'|'processing',sourceVersion}`, hazırken 200 ZIP + `X-Reader-Source-Version`, hatalı arşivde 422 `{status:'failed',sourceVersion,error}`. Yalnız kitap sahibi başlatabilir/okuyabilir.
- `GET /api/books/:id/pdf/pages/:page` → sayfanın kendi metni (metinli PDF’de üretilen metin), görselleri ve formülleri.
- `GET /api/books/:id/text-layer`, `POST /api/books/:id/text-layer` `{tier,pages,place?:'vps'|'compute',regenerate?}`, `DELETE /api/books/:id/text-layer/jobs[/:jobId]`, `DELETE /api/books/:id/text-layer`, `POST /api/books/:id/epub`: [local/README.md](../local/README.md#metinsiz-pdf--metinli-pdf--epub).

İşçi uçları **yalnızca** `Authorization: Bearer WORKER_SECRET` başlığını kabul eder:

- `GET /api/compute/queue`: “Bilgisayarım” işleri olan kitaplar, başlıkları ve **sayfa** sayımları `{books:[{bookId,title,counts,failed:[{pages,error}],jobs}],totals}`; model yüklemeden kuyruğu göstermek içindir.
- `POST /api/compute/queue/retry` `{bookId?}`: hatalı bilgisayar işlerini yeniden kuyruğa alır, güncel kuyruğu döndürür.
- `GET /api/compute/text-layer/jobs`: atomik iş alma; boşsa 204, varsa `{id,bookId,tier,pages,sourceVersion,pipelineVersion,leaseToken,leaseSeconds,inputUrl}`. İşçinin hat sürümü `pipelineVersion` ile aynı olmalıdır.
- `GET /api/compute/text-layer/jobs/:id/input`: aynı Bearer başlığına ek `X-Compute-Lease: leaseToken`; PDF akışı.
- `POST /api/compute/text-layer/jobs/:id/progress`: `{leaseToken,progress:{stage,done,total}}` → `{leaseSeconds}`; lease’i de yeniler (işçi en az 30 sn’de bir gönderir).
- `POST /api/compute/text-layer/jobs/:id/complete`: `{leaseToken,plan,report}` (`text-layer/cli.mjs --plan` çıktısı). İş dışındaki sayfanın planı veya geçersiz plan 400 alır ve iş hatalı olur; JSON sınırı 64 MiB.
- `POST /api/compute/text-layer/jobs/:id/fail`: `{leaseToken,error,requeue?:boolean}`. İşçi durması `requeue:true`, hat hatası `false` kullanır.

## Tarayıcıdan yapay zekâ hesabı bağlama

Özellik VPS’de varsayılan olarak kapalıdır. [Yerel prototipteki istemcileri](../local/README.md#kişisel-yapay-zekâ-hesapları) yalnızca sunucuda, sunucunun işlemci mimarisine uygun olarak kurun. Kullanıcının bilgisayarında veya telefonunda tarayıcı yeterlidir. Raspberry Pi üzerinde ARM64 istemci uyumluluğu ve bellek tüketimi henüz ölçülmedi.

1. Firebase girişini yapılandırın ve alan adını Firebase Authentication’da yetkilendirin. `DATA_DIR` kalıcı ve özel olmalıdır.
2. `vps/.env` içinde aşağıdaki örneğin alan adını değiştirin ve sunucuyu yeniden başlatın.

   ```dotenv
   HOST=127.0.0.1
   PORT=3000
   DISABLE_AUTH=false
   READER_AI_ORIGIN=https://kitap.example.org
   AI_CONCURRENCY=4
   ```

3. HTTPS sonlandıran yerel proxy veya Cloudflare Tunnel üzerinden `http://127.0.0.1:3000` hedefine yönlendirin. Dış isteğin `Host` başlığını koruyun ve güvenilir proxy’de `X-Forwarded-Proto: https` gönderin. `/api/ai/*` için önbelleği, yanıt tamponlamasını ve istek gövdesi günlüklerini kapatın. Açık giriş isteği sırasında ikinci bir onay isteği yapılabilir. Alan adı ve protokol eşleşmezse özellik sunulmaz.
4. Alan adı üzerinden `/api/runtime-config` yanıtında `authEnabled` ve `personalAI` değerlerini kontrol edin. İki ayrı Reader hesabıyla bağlanın ve birindeki bağlantıyı kesmenin diğerini etkilemediğini doğrulayın.
5. Kütüphane başlığındaki `/wiki` yolunu da aynı Reader sunucusuna yönlendirin. [Sohbet ve Wiki](../local/README.md#kişisel-yapay-zekâ-hesapları) bağlı Gemini hesabını varsayılan seçer. Wiki kayıtları `reader.db` içindedir. Önceki ciltler için isteğe bağlı arama sunucudan `https://itunes.apple.com/search` adresine erişir. `/wiki?library` kütüphane incelemesi seçilen kişisel hesap ve modelle çalışır. Markdown notları ve bağlantıları artımlı güncellenir. Tam metin araması için Node içindeki SQLite FTS5 kullanılır. Metinsiz sayfalar için VPS üzerinde Dengeli OCR kurulumu gerekir. Hesapların haritasını ve yarım kalan işlerinin ara sonuçlarını da `reader.db` saklar.

Bu sürüm güvenilen katılımcılarla deneme içindir. İstemciler her istek için ayrı süreçte ve profil dizininde çalışır. Aynı işletim sistemi kullanıcısını paylaşırlar. Herkese açık kullanımdan önce işlem ve dosya erişimini kullanıcı başına işletim sistemi düzeyinde ayırın. İstemcilerdeki hesap izinleri, kotalar ve kullanıcı onayı ayrıca geçerlidir.

## Reverse proxy ve doğrulama

`vps/nginx.conf` HTTP reverse proxy örneğidir. Gerçek alan adınızın TLS sertifikasını Nginx'e ekleyin; bilgisayar işçisini genel ağda çıplak HTTP üzerinden çalıştırmayın. TLS yoksa `compute/` sürümünün güvenli SSH tüneli yolunu kullanın. Oracle güvenlik listesi/NSG ve Ubuntu güvenlik duvarında gerekli SSH/HTTPS portlarını açın; reverse proxy kuruluysa uygulama 3000 portunu loopback'te tutun. Mevcut doğrudan genel okuyucu kullanılıyorsa `HOST=0.0.0.0` ve mevcut 3000 erişimi korunabilir; bu okuyucu bağlantısı TLS kurulana kadar şifrelenmez. Tek PM2 instance/fork kullanın: JSON kuyruk tek Node süreci tarafından yönetilir.

İzole kuyruk davranış testi:

```sh
node --test local/text-layer-jobs.test.js local/pdf-text.test.js
```

Ortak mevcut testler: `npm --prefix local test`. Gerçek HTTP denemesi için ayrı boş `DATA_DIR`, loopback `HOST`, başka `PORT` ve yalnızca bu denemede `DISABLE_AUTH=true` kullanın; `/api/runtime-config` auth kapalı bilgisini döndürür ve istemci giriş istemez. Bir sayfa için metin isteyip işin kuyrukta 202, bitince metinli PDF’in hazır olmasını gözlemleyin; bilgisayar işlerinde claim/input/progress/complete uçlarını gerçek işçiyle çalıştırın.

### Gerçek ARM64 VPS doğrulaması

Yeni kaynak sürümü mevcut PM2 `reader` servisine aktarıldı; genel `/api/runtime-config` yanıtı `mode:vps`, `pipelineVersion:15`, `authEnabled:true` döndürdü. Kimliksiz kitap isteği 401 olarak kaldı.

Aynı ARM64 makinede ayrı loopback portu/veri diziniyle mevcut iki Circe yüklemesi ve RLbook2018 üzerinde gerçek HTTP denemesi yapıldı. İki Circe kitabında kapak ve 9. sayfa yerleşik metin yolundan döndü. Deneme özgün PDF dosyalarının inode, boyut ve değişiklik zamanını korudu; geçici veri dizini kaldırıldı. Üretimin Firebase doğrulaması kapatılmadı.

### EPUB kaynakları ve PDF vurgu/içindekiler dağıtım doğrulaması

Ortak `local/` istemci ve PDF metin modülleri çalışan ARM64 VPS’ye kaynak yedeği alınarak aktarıldı. Genel okuyucunun `mode:'vps'`, `authEnabled:true` yapılandırması ve kimliksiz kitap isteğinin 401 sonucu korundu; sunulan istemci aktarılan kaynakla eşleşti. Aynı makinedeki izole loopback denemesinde gerçek Circe PDF’nin 9. sayfası yerleşik metin olarak, `nymph` ve `bride` sözcüklerinde kaynak italikle döndü; gerçek ReZero EPUB görseli 200 ve JPEG içeriğiyle yüklendi. Üretim kütüphanesi ve dört özgün kitabın inode/boyut/değişiklik zamanı değişmedi. Kalıcı PDF vakaları ve commit öncesi `npm --prefix local run check` komutu [local/README.md](../local/README.md#commit-öncesi-kalıcı-regresyon-kontrolü) içinde açıklanır; tarayıcı testleri üretim bağımlılığı değildir.
