# İsteğe bağlı ev bilgisayarı GPU işçisi (metin kuyruğu)

Bu klasör, **yalnız dışarı bağlantı kuran** ev bilgisayarı işçisidir. Ev bilgisayarında port açılmaz; VPS'ye HTTPS (veya şifreli SSH tüneli) üzerinden bearer kimlik doğrulamalı istekler yapılır. İşçi, VPS okuyucusunda **Ayarlar → Sayfaların metnini üret** bölümünde işleme yeri olarak **Bilgisayarım** seçilmiş işleri alır: bir PDF'nin bazı sayfaları, **Dengeli** veya **En yüksek** düzeyde. Ekonomik düzey ve “Sunucu” seçilmiş işler hiçbir zaman bu bilgisayara atanmaz; bilgisayara atanmış işler de VPS işlemcisine düşmez.

Her iş için PDF indirilir, sayfaların metni ortak hatla (`node local/text-layer/cli.mjs --plan`, GLM-OCR CUDA'da) üretilir ve sayfaların **planı** (görünmez metnin konumları) VPS'ye gönderilir; metinli PDF'i VPS yazar. İşçiyi ihtiyaç olduğunda başlatın; kuyruk `204` döndürünce kapanır. İşler VPS'de kalıcıdır; bilgisayar kapalıyken kaybolmaz.

## Gereksinimler

- Bu deponun tamamı (`compute/` yanında `local/` bulunmalı) ve **Node.js 22/24** ile `local/node_modules` (`npm --prefix local ci --omit=dev`).
- Windows veya Linux, Python 3.12.14 ve `uv`.
- CUDA 12.8 PyTorch paketine uygun güncel NVIDIA sürücüsü ve **BF16 destekleyen NVIDIA GPU**. İşçi `OCR_DEVICE=cuda` ile çalışır; GPU yoksa iş açık hata ile başarısız olur, işlemciye düşmez.
- **Dengeli** düzey için bu bilgisayarda [Tesseract](https://github.com/UB-Mannheim/tesseract/wiki) ve dil modelleri: Kurulum VPS ile aynı `tessdata_fast` kümesini (`eng tur deu fra spa ita por rus chi_sim jpn kor ara heb`) `compute\tessdata` içine indirir; işçi `TESSDATA_DIR` verilmemişse bu klasörü kullanır. İşin dili *otomatik* ise burada kurulu diller arasından algılanır; adı verilen dil burada yoksa iş bu nedenle başarısız olur. **En yüksek** düzey Tesseract gerektirmez.
- İlk işte Hugging Face'den indirilen model ağırlıkları için internet ve yeterli disk/GPU belleği. Model kimlikleri ve sabit revision'lar ortak `local/document-ocr-worker.py` içindedir.

## Kurulum

Windows'ta en kolayı **`compute\reader-compute.cmd` → Kurulum**: `compute\.venv` (CUDA PyTorch + ortak model bağımlılıkları), eksikse `local\node_modules` kurulur, Tesseract dil modelleri `compute\tessdata` içine indirilir (var olanlar atlanır); Tesseract yoksa uyarır. Elle, depo kökünde Windows PowerShell:

```powershell
uv venv --python 3.12.14 compute/.venv
uv pip install --python compute/.venv/Scripts/python.exe --index-url https://download.pytorch.org/whl/cu128 -r compute/cuda-requirements.txt
uv pip install --python compute/.venv/Scripts/python.exe -r compute/requirements.txt
npm --prefix local ci --omit=dev
Copy-Item compute/.env.example compute/.env
```

Linux:

```sh
uv venv --python 3.12.14 compute/.venv
uv pip install --python compute/.venv/bin/python --index-url https://download.pytorch.org/whl/cu128 -r compute/cuda-requirements.txt
uv pip install --python compute/.venv/bin/python -r compute/requirements.txt
npm --prefix local ci --omit=dev
cp compute/.env.example compute/.env
```

CUDA paketleri ayrı aşamada kurulmalıdır. Metin hattı, işçiyi çalıştıran Python'u (`OCR_PYTHON` ile değiştirilebilir) GLM-OCR için kullanır; Node yolu `node` (PATH) veya `READER_NODE`.

`compute/.env` içindeki `VPS_URL` ve `WORKER_SECRET` değerlerini ayarlayın. Secret VPS'deki `WORKER_SECRET` ile aynı, uzun rastgele değer olmalı; tarayıcı yapılandırmasına, URL'ye veya kaynak kontrolüne konmamalı. Ortam değişkenleri `.env` değerlerini geçersiz kılar. İşçi varsayılan olarak kendi klasöründeki `.env` dosyasını okur. Başka dosya: `--env-file /path/to/private.env`.

## Pencereli arayüz ve PowerShell başlatıcısı (Windows)

En kolay yol **`compute\Reader OCR.cmd`** dosyasına çift tıklamaktır: “Reader OCR — Bilgisayar işçisi” penceresi açılır.

- VPS'de bu bilgisayara atanmış her kitabı başlığıyla ve bekleyen / işlenen / tamamlanan / hatalı **sayfa** sayılarıyla gösterir; hatalı işlerin sayfaları ve hata metni kitabın altında listelenir. Kuyruğu okumak model yüklemez.
- **Kuyruğu işle** işleri sırayla alır; çalışan işin aşaması (sayfalar inceleniyor, düzen, okuma) durum satırında, ilerleme ve kalan süre tahmini çubukta görünür. Modeller her işin içinde yüklenir ve iş bitince bırakılır.
- **Durdur** ve pencereyi kapatma çalışan işi keser ve sayfalarını kuyruğa geri bırakır.
- **Hatalıları yeniden dene** hatalı işleri yeniden kuyruğa alır. **İş geldikçe otomatik işle** kuyruğa 5 dakikada bir bakar.
- **Ayar dosyası** `compute\.env` dosyasını açar (yoksa örnekten oluşturur).

Konsol menüsü için **`compute\reader-compute.cmd`** (veya `powershell -ExecutionPolicy Bypass -File compute\reader-compute.ps1`): pencereyi açma, kuyruğu gösterme, bir kez işleme, iş geldikçe işleme, hatalıları yeniden deneme, ayar dosyası, kurulum ve masaüstüne **Reader OCR** kısayolu oluşturma. Doğrudan: `-Action Gui|Status|Run|Watch|Retry|Setup|Shortcut|Settings`, `-WatchMinutes 5`, `-EnvFile <yol>`. Python olarak önce `compute\.venv`, yoksa mevcut `local\.venv-ocr` kullanılır.

## Çalıştırma

```powershell
compute/.venv/Scripts/python.exe compute/worker.py
```

```sh
compute/.venv/bin/python compute/worker.py
```

Komut satırı seçenekleri: `--status` kuyruğu gösterip çıkar (model yüklemez), `--retry-failed` hatalı işleri yeniden kuyruğa alıp kuyruğu gösterir, `--watch DAKİKA` iş geldikçe işler (Ctrl+C ile çıkılır).

İş alındıktan sonra işçi, metin hattının ilerlemesini en az 30 saniyede bir VPS'ye bildirir; bu bildirim lease'i de yeniler. Ctrl+C veya SIGTERM çalışan hattı durdurur ve işi yeniden kuyruğa bırakır. Hat hatası işin `failed` olmasına yol açar ve diğer işler işlenir; iletişim/teslim hatası aktif işi yeniden kuyruğa bırakmayı deneyip açık hata ile durur. Bağlantı tamamen kopmuşsa VPS lease zaman aşımı işi kurtarır. Çıkış kodları: başarılı boşaltma `0`, hata `1`, kullanıcı durdurması `130`.

Bellek sınırı: her işin metin hattı (Node ve onun başlattığı OCR Python'u) bir Windows iş nesnesindedir; birlikte en çok `TEXT_LAYER_RAM_GB` (varsayılan 8; `0` sınırı kapatır) RAM + `OCR_GPU_MEMORY_GB` (varsayılan 6) ayırabilirler. İkincisi GLM-OCR'ın GPU'da tutabileceği bellektir: Windows CUDA'nın tuttuğu GPU belleğini de sürecin commit'ine sayar (1 GiB GPU ayırması commit'i 1026 MB artırdı, fiziksel RAM'i değiştirmedi). Sığmayan toplu okuma ikiye bölünerek okunur; sınırı aşan iş "bellek sınırına ulaştı" nedeniyle başarısız olur, bilgisayarın diğer programları belleğini korur. İşçi kapanınca hat da kapanır.

`VPS_CONNECT_TIMEOUT_SECONDS`, `VPS_READ_TIMEOUT_SECONDS`, `VPS_WRITE_TIMEOUT_SECONDS` ağ sürelerini ayarlar. `VPS_DELIVERY_ATTEMPTS` aynı lease sonucunun idempotent teslim denemesi sayısıdır. TLS sertifika doğrulaması kapatılmaz ve yönlendirmeler izlenmez. Üretimde HTTPS zorunludur. `http://127.0.0.1:PORT` / `http://localhost:PORT` yerel deneme için kabul edilir. Yalnız izole geçici geliştirme ağında açıkça `ALLOW_UNSAFE_HTTP=true` ayarıyla diğer HTTP adresleri kullanılabilir; bu durumda secret ve PDF düz metin taşınır, üretimde kullanılmamalıdır.

### HTTPS henüz yoksa: otomatik outbound SSH tüneli

Doğrudan HTTP `:3000` ile çalışan VPS için token’ı açık internette düz metin göndermeyin. Worker kendi SSH tünelini açıp kapatabilir; ayrı bir kalıcı servis veya evde port yönlendirme gerekmez. Windows/Linux OpenSSH istemcisi kurulu olmalıdır.

Önce VPS’nin SSH host fingerprint’ini sağlayıcının konsoluyla doğrulayıp normal bir `ssh -i <anahtar> ubuntu@<VPS-IP>` bağlantısıyla `known_hosts` kaydını oluşturun. Worker `StrictHostKeyChecking=yes` ve `BatchMode=yes` kullanır; bilinmeyen/değişmiş sunucu anahtarını veya parola sorusunu sessizce kabul etmez.

`compute/.env`:

```dotenv
SSH_HOST=VPS-IP-VEYA-SSH-HOST
SSH_USER=ubuntu
SSH_KEY_FILE=C:/Users/USER/.ssh/reader_compute.key
SSH_PORT=22
SSH_REMOTE_PORT=3000
WORKER_SECRET=VPS-ILE-AYNI-UZUN-RASTGELE-SECRET
```

`SSH_HOST` doluysa `VPS_URL` yerine şifreli SSH üzerinden VPS’nin `127.0.0.1:SSH_REMOTE_PORT` adresine bağlanılır. Dinleme portu yalnız ev bilgisayarının loopback adresinde ve otomatik seçilir; internete açılmaz. Kuyruk boşalması, hata veya kullanıcı durdurmasında SSH süreci de kapatılır. SSH anahtarı repoya kopyalanmaz. OpenSSH “bad permissions” hatası verirse anahtar dosyasına yalnız kendi kullanıcınızın erişmesine izin verin (Linux `chmod 600`; Windows kullanıcıya özel ACL). Özgün anahtarın geniş izinlerini korumanız gerekiyorsa kullanıcıya özel izinli ayrı bir kopya kullanın.


## Sunucusuz deneme

Aynı hat VPS olmadan da çalışır (Local'in kullandığı komut):

```powershell
node local/text-layer/cli.mjs "path/to/kitap.pdf" "$env:TEMP/metinli.pdf" --tier=high --pages=7-8
```

`--plan` ile çıktı, işçinin VPS'ye gönderdiği `{plan, report}` JSON'udur. Uçtan uca kanıt için VPS'de bir sayfayı “Bilgisayarım” ile kuyruğa alıp işçiyi çalıştırın ve VPS okuyucusunda **Metinli PDF’i aç** ile sayfanın metnini kontrol edin.

## VPS protokolü

Tüm istekler `Authorization: Bearer WORKER_SECRET` taşır; secret ve lease URL'ye eklenmez.

- `GET /api/compute/queue`: “Bilgisayarım” işleri olan kitaplar, başlıkları ve sayfa sayımları (`pending/processing/completed/failed`, hatalı işlerin sayfaları ve hata metni). `POST /api/compute/queue/retry` `{bookId?}` hatalı işleri yeniden kuyruğa alır.
- `GET /api/compute/text-layer/jobs`: atomik olarak bir iş alır; boşsa `204`. Claim: `id`, `bookId`, `tier` (`mid`/`high`), `pages`, `sourceVersion`, `pipelineVersion`, `leaseToken`, `leaseSeconds`, `inputUrl`. İşçinin `PIPELINE_VERSION` değeri VPS'ninkiyle aynı olmalıdır; farklıysa işçi açık hata ile durur.
- `GET /api/compute/text-layer/jobs/:id/input`: `X-Compute-Lease` header'ı ile doğrulanan PDF akışı.
- `POST /api/compute/text-layer/jobs/:id/progress`: `{leaseToken,progress:{stage,done,total}}`; yanıt `{leaseSeconds}`. Lease reddedilirse sonuç gönderilmez.
- `POST /api/compute/text-layer/jobs/:id/complete`: `{leaseToken,plan,report}`. VPS planı doğrular (yalnız işin sayfaları, sayısal geometri), sayfa plan deposuna ekler ve metinli PDF'i yeniden yazar; aynı lease için tekrar teslim idempotenttir.
- `POST /api/compute/text-layer/jobs/:id/fail`: `{leaseToken,error,requeue}`; kullanıcı durdurması/iletişim hatası için `true`, hat hatası için `false`.
