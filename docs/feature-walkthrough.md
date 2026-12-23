> Aşağıdaki doğrulama sonuçları ilgili tarihteki sürümlere aittir.

# Yeni özellikler — kullanım walkthrough'u

Bu rehber, cihaz bazlı okuyucu ayarlarını, cümle ayracını ve cihazlar arasında kaldığınız yerden devam etmeyi, ayrı giriş/kayıt formunu, sunucu yönetim panelini, metinsiz PDF’lerin sayfa metnini üretmeyi ve ev bilgisayarı işçi penceresini gösterir.

## Nerede kullanılabilir?

| Özellik | Local | VPS |
| --- | --- | --- |
| Cihaz ayarları, ayraç ve okuma konumu | Var; giriş kapalıysa sunucunun tek kullanıcı profili | Hesaba bağlı |
| Ayrı giriş / hesap oluşturma | Firebase girişinin etkin olduğu kurulumda | Var |
| `/admin` yönetim paneli | Yönetici tanımlandığında | Yönetici tanımlandığında |
| Sayfaların metnini üret (metinli PDF, EPUB) | Aynı makinede | VPS işlemcisi veya ev GPU işçisi |
| Ev bilgisayarı işçi penceresi | Uzak işçi kullanılmaz | `compute/` ile kullanılabilir |

Cihazlar arası denemelerde **aynı sunucuya ve aynı hesaba** bağlanın; her iki cihazda da aynı kitap kaydı açılmalıdır. Yeni kitap yüklemek gerekmez.

## 1. Telefonda küçük, bilgisayarda büyük yazı

1. Bilgisayarda bir kitabı açın ve sağ alttaki **Ayarlar** düğmesine basın.
2. Panelin üstündeki **Bu cihaz** satırında cihaz türünü, tarayıcıyı ve işletim sistemini görün. Örneğin `Bilgisayar · Edge · Windows`.
3. Yazı boyutunu, satır aralığını, sayfa genişliğini ve kenar boşluklarını kendinize göre ayarlayın. Değişiklikler hemen uygulanır; hesap kaydı kısa bir gecikmeyle tamamlanır. Paneldeki kayıt durumunu takip edin.
4. Telefonda aynı hesaba girip aynı kitabı açın. Hesabın daha önce görmediği bir telefon, bilgisayarın büyük yazı ölçülerini kullanmaz.
5. Telefonda yazı boyutunu örneğin **19 px** yapın. Telefonu yenileyince 19 px korunur; bilgisayardaki yazı boyutu değişmez.

Hesapta bu tür için varsayılan ya da önceki bir cihaz kaydı yoksa başlangıç ölçüleri şöyledir:

| Cihaz | Yazı boyutu | Satır aralığı | Sayfa genişliği üst sınırı | Yan boşluk | Paragraf aralığı |
| --- | --- | --- | --- | --- | --- |
| Telefon | 17 px | 1,6 | 700 px | 20 px | 1 em |
| Tablet | 20 px | 1,8 | 800 px | 40 px | 1,2 em |
| Bilgisayar | 24 px | 2 | 900 px | 80 px | 1,5 em |

Sayfa genişliği bir üst sınırdır; içerik küçük ekrana sığacak şekilde daralır. Mevcut tarayıcıda önceden sakladığınız ayarlar korunur. Cihaz, **tarayıcı kurulumu** demektir: aynı bilgisayardaki Edge ve Chrome ayrı cihaz sayılır. Bilgisayar penceresini daraltmak onu telefon profiline dönüştürmez.

Yazı tipi, renkler/tema, okuma modu, PDF düzeni ve metin/PDF oranı da cihazın ayarlarına dahildir. Hesabın ilk telefonu başlangıçta hesabın son kullanılan temasını alır; sonraki değişiklikleri kendi profilinde tutar.

### Yeni telefonlar için kendi varsayılanınızı seçin

1. Telefonda istediğiniz ölçüleri ayarlayın.
2. Ayarlar panelindeki **Telefon için varsayılan yap** düğmesine basıp onaylayın.
3. Hesabın ilk kez gördüğü başka bir telefon bu ayarlardan başlar. Mevcut bilgisayar ve mevcut telefon profilleri değişmez.
4. **Cihaz varsayılanlarına dön** düğmesi, bu cihaz türü için hesapta kaydettiğiniz varsayılanı; yoksa türün başlangıç ölçülerini uygular.

Hesap varsayılanı yoksa yeni cihaz, hesabın en son ayarlanmış **aynı türdeki** cihazından başlar. Örneğin 19 px kullanan kayıtlı telefon varsa ikinci telefon da 19 px ile açılır.

## 2. Devam edeceğiniz cümleye ayraç koyun

1. Kitapta devam etmek istediğiniz cümleyi ekrana getirin.
2. Üst kenara gelerek veya sayfanın ortasına dokunarak üst çubuğu açın. **Ayraç** simgesine basın; klavyede **B** de aynı pencereyi açar. Sayfaya git simgesi artık **#** işaretidir.
3. **Cümleye ayraç koy** düğmesine basın.
4. Kitap metnindeki cümleye dokunun/tıklayın. Seçtiğiniz cümle vurgulanır ve aynı zamanda kaldığınız yer olur. Klavyeyle seçim modunda **Enter**, ekrandaki ilk görünür cümleye ayraç koyar; **Escape** seçimi iptal eder.
5. Kayıt tamamlandıktan sonra aynı kitabı diğer cihazda açın. Kitap farklı font ve sayfa ölçüleriyle de aynı kaynak cümleyi içeren yerde açılır.

Her kitapta tek ayraç tutulur; yeni ayraç öncekinin yerini alır. **B → Ayraca git** ile ona dönebilir, **Kaldır** ile ayracı kaldırabilirsiniz. Aynı pencerede hesapta saklanan son okuma konumu ve onu kaydeden cihaz da gösterilir; farklı yerdeyseniz **Bu konuma git** düğmesi görünür.

Ayraç cümlesi ekranda kaldığı sürece okuma konumu o cümlede tutulur. Okumaya devam edip cümleyi ekrandan çıkarınca normal konum kaydı ilerler; ayraç ayrıca saklanır. PDF'de ayracı kaynak resimde değil, okuyucunun metin tarafındaki bir cümleye koyun.

## 3. Cihaz değiştirirken kaldığınız yer korunsun

1. Telefonda birkaç sayfa ilerleyin ve hesabın konumu kaydetmesine izin verin.
2. Bilgisayarda aynı kitabı açın. Telefonun kaynak metin konumuna gidilir; bilgisayarın farklı sayfa sayısı aynı cümleyi başka bir sayfaya yerleştirebilir.
3. Bilgisayar sekmesini açık bırakıp telefonda ilerlemeye devam edin.
4. Bilgisayar sekmesine geri dönün. Hesapta yeni bir konum varsa oraya geçilir ve üst ortada **Son kaldığınız yere geçildi** bildirimi çıkar. **Geri al** önceki görünümünüze döndürür.

Geride kalmış bir cihazı yalnız açıp kapatmak hesaptaki konumu değiştirmez. Yeni konumu henüz görmemiş cihazın kaydırma/sayfa çevirme kaydı, başka cihazın daha ileri kaydını geriye götürmez. Çakışma bildirimindeki **Oraya git** hesap konumuna geçer; **Burada devam et** bulunduğunuz yeri bilinçli olarak yeni konum seçer.

**İçindekiler, sayfaya git, kitap içi link ve ayraca git** açık gezinme tercihleridir ve kaydedilir. Bu nedenle isteyerek eski bir bölüme gitmek mümkündür. Uygulamanın sesli okuması veya Edge Read Aloud aktifken otomatik cihaz geçişi okunan metni yerinden oynatmaz. Ağ hatasında başarısız konum yazımı yeniden denenir; çevrimdışı bir cihaz diğer cihazların yeni kayıtlarını alamaz.

## 4. Giriş yapma ve hesap açma ayrı

1. Var olan hesabınız için **Giriş Yap** ekranında e-posta ve şifrenizi girin.
2. Yanlış şifre veya yeni bir e-posta ile giriş başarısızsa hata gösterilir; hesap oluşturulmaz.
3. Yeni hesap istiyorsanız **Hesap oluştur** bağlantısıyla kayıt moduna geçin.
4. E-posta, şifre ve **şifre tekrarı** alanlarını doldurun. İki şifre eşleşmezse kayıt gönderilmez.
5. Hesap oluşturma tamamlanınca kendi kütüphaneniz açılır. Mevcut hesaba dönmek için formdaki giriş bağlantısını kullanabilirsiniz.

Bu ayrım Local/VPS okuyucusunda ve sunucunun yönetim sayfasındaki giriş formunda ortaktır. Firebase girişi kapalı tek kullanıcı Local kurulumunda giriş formu gösterilmez.

## 5. Sunucu yönetim paneli

### Yönetici erişimini hazırlayın

1. Sunucunuzdaki **`/admin`** adresini açıp kendi hesabınızla giriş yapın. Yetkiniz yoksa sayfa hesap kimliğinizi (UID) ve yapılandırılacak satırı gösterir.
2. VPS'de sunucu env dosyasına (`/etc/reader/reader.env` veya `vps/.env`) kendi UID'nizi ekleyin:

   ```dotenv
   ADMIN_UIDS=<kendi-firebase-uid>
   ```

   Alternatif olarak zaten size ait, kayıtlı e-posta için `ADMIN_EMAILS=<kendi-eposta-adresiniz>` kullanabilirsiniz. Birden çok UID/e-posta virgülle ayrılır.

3. VPS servisini yeniden başlatın:

   ```sh
   sudo systemctl restart reader.service
   ```

4. `/admin` sayfasını yenileyin. Yönetici hesabıyla okuyucunun kütüphane başlığında **Yönetim** bağlantısı da çıkar.

Local'de karşılık gelen dosya `local/.env`'dir; Node sunucusunu yeniden başlatın. Firebase'siz tek kullanıcı Local için `ADMIN_UIDS=local_user` kullanılabilir. Bu ayarlar yalnız sunucuda tutulur.

### Panelde ne göreceksiniz?

- Hesap sayısı, kitap sayısı, kullanılan toplam alan ve diskte kalan boş alan.
- Her hesabın e-postası/UID'si, kitap sayısı, kullanılan alanı, son görülme zamanı ve erişim durumu.
- Kitap dosyaları, PDF sayfa ve metin planı önbelleği ile sayfa düzeni önbelleğinin ayrı alan kullanımı.
- VPS işlemcisi ve bilgisayar metin kuyruklarının bekleyen, işlenen ve hatalı sayfa sayıları.
- **Kitaplar** düğmesinde hesabın kitapları, ilerlemesi, son okunduğu cihaz ve cihaz ayarı kayıtları.

**Yenile** güncel durumu getirir. **Erişimi kapat**, hesabın bu sunucuya erişimini keser ve kitaplarını korur; **Erişimi aç** geri izin verir. Hesabın kitap listesinde tek kitap silinebilir.

**Sil**, onay için hesabın e-postasını (e-posta yoksa UID'sini) yazmanızı ister. İşlem bu sunucudaki kitapları, önbellekleri, konumları, ayraçları ve cihaz ayarlarını kaldırır; hesabın sunucu erişimini kapatır. Erişimi yeniden açmak silinen verileri geri getirmez. Kendi yönetici hesabınızı kapatamaz veya silemezsiniz.

Firebase giriş hesabının kendisi yalnız sunucuya Firebase yönetici anahtarı verildiyse birlikte silinir; yoksa Firebase Console → Authentication üzerinden yönetilir ve panel bunu tek satırla söyler.

### Firebase kullanıcıları (isteğe bağlı)

VPS'e ayrı, en az yetkili bir hizmet hesabı anahtarı verip env dosyasına `FIREBASE_SERVICE_ACCOUNT_FILE=<anahtarın yolu>` yazarsanız (adımlar: [vps/README.md](../vps/README.md#firebase-kullanıcı-yönetimi-isteğe-bağlı)) panelde **Firebase kullanıcıları** bölümü çıkar:

- Projenin bütün Firebase hesapları: e-posta, UID, oluşturma ve son giriş zamanı, giriş yolu, durum, bu sunucudaki kitapları. **Ara** tam e-posta adresi veya UID ile bulur.
- **Devre dışı bırak / Etkinleştir** ve **Oturumları kapat**: hesap yeni oturum açamaz; açık oturumu en geç bir saat içinde kapanır (bu sunucudan hemen çıkarmak için **Erişimi kapat**).
- **Sil**: yukarıdaki silme ve Firebase hesabının silinmesi.

## 6. Metinsiz PDF'nin sayfalarına metin üretin

Taranmış veya harfleri çizim olarak kaydedilmiş (örn. “Microsoft: Print To PDF”) PDF’de metin sütunu boştur; Ayarlar bunu söyler. Sayfa sayfa OCR modu yoktur: metin seçtiğiniz sayfalar için **bir kez** üretilir ve görünmez katman olarak kaynak sayfanın üstüne yazılır.

1. PDF'yi açın, **Ayarlar → Sayfaların metnini üret** bölümünü açın.
2. **Doğruluk düzeyi**: Ekonomik (Tesseract + PP-OCR, işlemci), Dengeli (ayrıca iki motorun ayrıştığı satırlarda GLM-OCR) veya En yüksek (GLM-OCR, formüller LaTeX). VPS’te Dengeli/En yüksek yalnız Bilgisayarım (GPU) ile çalışır. Ekonomik/Dengeli’de **Belge dili**: *Otomatik algıla* veya sunucuda kurulu bir dil (Türkçe, İngilizce, Almanca, Çince…); kullanılan dil iş listesinde ve sayfa kalitesinde görünür.
3. **Sayfalar**: *Yalnız bu sayfa*, *Sayfa aralığı* veya *Tüm kitap*. VPS'de Dengeli/En yüksek için **İşleme yeri** de seçilir (sunucu işlemcisi veya Bilgisayarım).
4. **Metin üretmeyi başlat**. İş listesinde aşama ve ilerleme görünür; bekleyen veya çalışan işi **İptal et**, hatalı işi **Kaldır** ile silebilirsiniz.
5. İş bitince **Metinli PDF’i aç**. Metinli PDF'de Ayarlar, üretilen sayfa sayısını ve doğrulanan kelime oranını; geçerli sayfa için doğrulanmamış kelime sayısını gösterir. Metinli PDF okunurken yeni sayfalar eklenirse sayfalar yeniden açmadan güncellenir.
6. Kütüphane kartındaki **Metin** menüsünden metinli PDF'i ve EPUB'u açabilir veya indirebilirsiniz; tüm kitabı tek düğmeyle bir düzeyde kuyruğa alabilirsiniz. EPUB metinli PDF'den yapılır; metni olmayan sayfalar görüntü olarak yer alır.

**Metin katmanını sil**, üretilen bütün metni, metinli PDF'i ve EPUB'u siler; kaynak PDF kalır.

## 7. Ev bilgisayarı işçi penceresi

### VPS'den bir iş gönderin

1. VPS okuyucusunda PDF'yi açın, **Ayarlar → Sayfaların metnini üret** bölümünü açın.
2. Düzey olarak **Dengeli** veya **En yüksek**, **İşleme yeri → Bilgisayarım / GPU işçisi** seçin.
3. İlk deneme için **Yalnız bu sayfa** seçin veya küçük bir sayfa aralığı girin.
4. **Metin üretmeyi başlat**. İş, ev bilgisayarı bağlanana kadar kalıcı VPS kuyruğunda bekler.

### Bilgisayarda işleyin

1. [Compute kurulum rehberindeki](../compute/README.md) bağlantı, CUDA ortamı, Node.js ve `local/node_modules` kurulumunu hazırlayın (menüdeki **Kurulum** bunları yapar). Dengeli düzey bu bilgisayarda Tesseract da ister. VPS ile işçinin `WORKER_SECRET` değeri eşleşmelidir; bağlantı HTTPS veya rehberdeki şifreli SSH tüneli üzerinden kurulur.
2. **`compute/Reader OCR.cmd`** dosyasına çift tıklayın.
3. Açılan **Reader OCR — Bilgisayar işçisi** penceresinde kitap adını ve **Bekliyor / İşleniyor / Tamamlandı / Hatalı** sayfa sayılarını görün. **Kuyruğu yenile** yalnız kuyruk bilgisini alır; model yüklemez.
4. **Kuyruğu işle** düğmesine basın. Her iş için modeller yüklenir, sayfaların metni üretilip VPS'ye teslim edilir; VPS metinli PDF'i yazar. Aşama durum satırında, ilerleme ve kalan süre tahmini çubukta görünür.
5. Kuyruk boşalınca işlem biter; modeller iş bitince bellekten bırakılır. Okuyucunun bu sırada açık kalması gerekmez.

**Durdur** veya pencereyi kapatma çalışan işi keser ve sayfalarını kuyruğa geri bırakır. **Hatalıları yeniden dene**, hatalı işleri yeniden kuyruğa alır.

**İş geldikçe otomatik işle**, her beş dakikada bir kuyruğa bakar. **Ayar dosyası** bağlantı ayarlarını açar; değiştirdikten sonra pencereyi yeniden açın. Ayar dosyası ve anahtarlar repoya eklenmez.

Konsol menüsü için **`compute/reader-compute.cmd`** dosyasını açın. Menüden masaüstüne **Reader OCR** kısayolu oluşturabilirsiniz. Bu arayüz VPS'nin bilgisayar kuyruğu içindir; Local metni aynı makinede üretir. Ev ağında port açılması gerekmez.

## 8. Kitap wikisi ve kütüphane haritası

Kitap seçtikten sonra Wiki ekranında bağlı yapay zekâ hesabını ve modeli seçin. Kurgu wikisi okuma konumunuza göre açılır. Cilt ve sayfa sınırını değiştirerek görünümü inceleyebilirsiniz. Kaynağı gör bölümünde alıntı ve varsa fiziksel özellik vurguları görünür.

Kütüphane haritasında Kaynaklar ve kitap türleri bölümünü açın. Türleri belirlerken başlık, künye ve içindekiler incelenir. Gerektiğinde kısa bir metin örneği okunur. Web seçeneği açıksa belirsiz kitapların yalnızca başlığı aranır. Belirsiz türleri yeniden araştırabilir veya elle seçebilirsiniz.

Ders adı verdiğiniz kurgu dışı kitaplar ders altında ayrıntılı konu fihristine girer. Diğer kurgu dışı kitaplar Genel kültür altında görünür. Harita tüm kitapları işler. Spoiler korumasını harita görünümünden açabilirsiniz.

## Doğrulanan sonuç

8 Ekim 2026 tarihli `npm --prefix local run check` koşusu başarılıdır:

- **135 davranış testi** geçti.
- **Local, VPS ve dönemin Hosting sürümünde toplam 102 gerçek okuyucu senaryosu** geçti. Node raporundaki üç üst grup ile birlikte sonuç 105/105'tir.
- Telefonun 17 px ile başlaması, ayar değişikliğinin hesaba ulaşması ve masaüstü ölçülerini değiştirmemesi; ikinci telefonun ayarları devralması ve yenilemede korunması doğrulandı.
- Başka cihazda aynı ayraç cümlesinin görünmesi ve geride kalmış cihazın ileri konumu geriye yazamaması doğrulandı.
- Yanlış/yeni e-posta ile girişin hesap açmaması ve ayrı kayıt akışı doğrulandı.
- Yönetim/sahiplik API'leri ve işçi kuyruğu ilgili davranış testlerinde doğrulandı. Okuyucu testleri gerçek model çıkarımı çalıştırmaz.

Bu rapor izole test sonucudur. Canlı VPS'de yönetici tanımı ve ev işçisi bağlantı ayarları kurulumunuza aittir; bu dosya onları kendiliğinden değiştirmez. Ayrıntılı kurulumlar: [Local](../local/README.md), [VPS](../vps/README.md), [Compute](../compute/README.md).
