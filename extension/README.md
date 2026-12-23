# Reader Sesli Okuma eklentisi (Chrome ve Edge)

Reader'ın sesli okumasını haber siteleri gibi herhangi bir sayfaya taşır. Sayfanın ana makalesini (başlık, özet, metin,
ara başlıklar, alıntılar, resim altı yazıları) uygulamadaki gibi okur: okunan paragraf kesik çizgili bir kutuyla, okunan
kelime renkli zemin ve alt çizgiyle işaretlenir; okunan yer ekranda tutulur. Menü, reklam, paylaşım düğmeleri, "ilgili
haberler" ve "en çok okunanlar" listeleri, bülten kutuları, etiketler, yorumlar, fotoğraf kaynakları, çerez uyarıları ve
yalnız ekran okuyucular için gizlenmiş metin okunmaz.

## Kurulum

**Siteden (kullanıcılar için):** kütüphanedeki **Eklenti** düğmesi `/reader-extension.zip` dosyasını indirir ve kurulum
adımlarını gösterir. Local/VPS sunucusu bu zip'i çalıştığı koddan (`buildExtensionZip`, `extension/build.mjs`) süreç
başına bir kez üretir. VPS servisi yeniden başlayınca eklenti güncel kaynakla paketlenir. Chrome/Edge mağaza
dışındaki eklentiyi tek tıkla kurmaz: zip çıkarılır ve aşağıdaki gibi **Paketlenmemiş öğe yükle** ile yüklenir.

**Depodan (geliştirme):**

Eklenti, okuyucunun sesli okuma kodunu (`reader-core/reader-tts.js` ve kullandığı modüller) kendi içine kopyalayarak
kullanır; kaynak tektir. Bu yüzden yüklemeden önce bir kez kopyalama adımı çalıştırılır (Node.js gerekir):

```sh
node extension/build.mjs
```

Bu komut `extension/core/` klasörünü oluşturur (git'e girmez). Sonra:

- **Chrome:** adres çubuğuna `chrome://extensions` yazın, sağ üstten **Geliştirici modu**'nu açın, **Paketlenmemiş öğe
  yükle**'ye (Load unpacked) basıp deponun `extension` klasörünü seçin.
- **Edge:** `edge://extensions` sayfasında soldaki **Geliştirici modu**'nu açın, **Paketlenmemiş yükle**'ye (Load
  unpacked) basıp `extension` klasörünü seçin.

Turuncu kulaklık simgesi araç çubuğunda görünmezse yapboz (Uzantılar) menüsünden sabitleyin.

**Güncelleme:** depoyu güncelledikten sonra `node extension/build.mjs` komutunu yeniden çalıştırın ve uzantılar
sayfasında eklentinin kartındaki **Yeniden yükle** düğmesine basın. Açık sekmelerde eski sürüm sayfa yenilenene kadar
kalır.

## Kullanım

- **Okumayı başlatma:** araç çubuğundaki turuncu kulaklık düğmesine basın ya da **Alt+P** kısayolunu kullanın. Okuma,
  ekranda görünen ilk makale kelimesinden başlar; makale ekranda değilse başına gidilir. Bir sitenin penceresi (ör.
  çerez onayı) bütün sayfayı kaplıyorsa okuma yine makalenin başından başlar.
- **Duraklatma ve sürdürme:** aynı düğme ya da Alt+P; sayfanın sağ altındaki turuncu düğme de aynı işi görür.
- **Sayfaya sonradan eklenen metin:** okuma makalenin sonuna gelince durmaz; sayfa yeni metin eklerse (ör. Claude'un
  hâlâ yazılmakta olan ya da yeni gelen cevabı) okuma onu da okur. 15 saniye boyunca yeni metin gelmezse okuma biter.
- **PDF:** tarayıcının PDF görüntüleyicisine eklenti ulaşamaz. Okuma başlatılınca PDF sitenin oturumuyla yeniden
  alınır ve aynı görünümle yeniden çizilir (PDF.js, Firefox'un görüntüleyicisi gibi); okunan kelime ve paragraf
  PDF'in kendi yazısının üzerinde işaretlenir. Görüntüleyicide metin seçip sağ tıklayıp **Seçili yerden sesli oku**'yu
  seçerseniz okuma o metnin PDF'teki ilk geçtiği yerden başlar; araç çubuğu düğmesi görüntüleyicinin hangi sayfada
  olduğunu göremez, PDF'in başından başlar. Üstteki çubukta sayfa numarası, yakınlaştırma (−/+, **Sığdır**; Ctrl+tekerlek,
  Ctrl +/−/0 de çalışır) ve **İndir** vardır; çizim, döndürme ve yazdırma için **Chrome görüntüleyicisi** düğmesi (ya da
  sayfayı yenilemek) Chrome'un kendi görüntüleyicisine döndürür. Bir hata olursa araç çubuğu simgesinde **!** çıkar,
  üzerine gelince nedeni yazar.
- **Okurken başka yerden sürdürme:** okurken metin seçip düğmeye ya da Alt+P'ye basın; okuma duraklamaz, seçimden sürer.
- **Seçili metinden başlatma:** okuma kapalıyken bir kelimeyi ya da metni seçip düğmeye veya Alt+P'ye basın; okurken
  de sağ tıklayıp **Seçili yerden sesli oku**'yu seçin. Seçim makalenin dışındaysa (ör. bir yorum) yalnız seçimin
  bulunduğu kutu okunur.
- **Bir paragraftan başlatma:** okuma açıkken (oynarken ya da duraklatılmışken) makaledeki bir kelimeye tıklayın; okuma
  oradan sürer. Bağlantılara tıklamak bağlantıyı her zamanki gibi açar.
- **Kontrol çubuğu (sağ altta):** turuncu oynat/duraklat, önceki paragraf, sonraki paragraf, okuma hızı, ses seçimi ve
  okumayı bitirme (✕). Bitirince çubuk ve işaretler sayfadan kalkar.
- **Kısayolu değiştirme:** `chrome://extensions/shortcuts` (Edge'de `edge://extensions/shortcuts`).

Hız ve ses seçimi eklentide saklanır ve bütün sitelerde geçerlidir. Ses, uygulamadaki gibi sayfanın diline göre
sıralanır (**Çok dilli**, **sayfanın dili**, **Diğer diller**) ve seçim her dil için ayrı hatırlanır. Hız seçicisi yalnız
seçili sesin gerçekten ulaştığı hızları gösterir.

## Sesler

Kontrol çubuğundaki **Ses kaynağı** seçicisi iki kaynak sunar; seçim saklanır:

- **TTS API (Edge sesleri)** (varsayılan): Microsoft Edge'in doğal çevrimiçi sesleri (ör. Türkçe "Emel", çok dilli
  sesler); kelime vurgusu sesle birebir ilerler. **Chrome'da da** çalışır ve hesap ya da sunucu gerektirmez: ses,
  eklentinin kendi gizli sayfasında çalınır (sitenin kurallarından ve otomatik oynatma engelinden etkilenmez).
  Reader sunucusu bağlıysa sesler onun TTS API'sinden gelir (aşağıda); sunucu bağlı değilse ya da ses vermeden
  hata verirse doğrudan Microsoft'un servisinden.
- **Tarayıcı sesi:** tarayıcının kendi sesleri. Edge'de yine Microsoft'un doğal sesleri; Chrome'da Google sesleri kelime
  sınırı bildirmediği için vurgu uygulamadaki gibi cümle cümle tahminle ilerler ve aralarında **Türkçe ses yoktur**
  (Windows'ta kurulu sistem sesleri, ör. "Microsoft Tolga", listede görünür; Linux'ta Türkçe sayfa İngilizce sesle okunur).

**Microsoft servisi hakkında:** TTS API, Edge'in Sesli Oku (Read Aloud) özelliğinin belgelenmemiş servisidir; sunucudaki
edge-tts de aynısını kullanır (kişisel proje kararı). Servis yalnız Edge'i kabul ettiği için eklenti, **yalnız kendi**
isteklerinde tarayıcı kimliğini ve kökeni Edge'in Sesli Oku'su gibi gönderir (`rules.json`); sitelerin istekleri
değişmez. Bağlantı belirteci edge-tts 7.3.1'den JavaScript'e çevrilmiştir: Microsoft belirteci değiştirir ve edge-tts
güncellenirse eklentinin de güncellenmesi gerekir; o zamana kadar sunucu bağlıysa onun yolu çalışır.

Okunan metin iki yolda da Microsoft'a gider (Chrome'un Google sesleri ise Google'a). Bilgisayarın kendi sesleri
("Online"/"Google" adı geçmeyenler) metni dışarı göndermez.

### Reader sunucusu bağlamak (isteğe bağlı)

Eklenti simgesine sağ tıklayıp **Seçenekler**'i açın:

1. Sunucu adresini (`http://localhost:3000` ya da VPS adresiniz) yazıp **Bağlan**'a basın; tarayıcı eklentiye o adrese
   erişim izni ister.
2. Sunucu hesap istiyorsa (VPS) Reader hesabınızın e-posta ve şifresiyle giriş yapın. Şifre saklanmaz; eklenti yalnız
   Firebase'in verdiği oturumu tutar ve süresi dolmadan yeniler. Giriş, uygulamanın Firebase projesinin API anahtarıyla
   yapılır; anahtar Google Cloud'da yalnız belirli sitelere kısıtlanmışsa eklentiden giriş reddedilir.
3. Yeni ayar, açık sekmelerde sayfa yenilenince geçerli olur. **Çıkış yap** oturumu, **Sunucuyu kaldır** sunucuyu ve
   erişim iznini siler.

Sunucu, eklentinin sabit kimliğinden (`chrome-extension://eihojopagnlgfggmnkkebbafdhmdehik`) gelen isteklere yalnız ses
uçlarında izin verir (`READER_EXTENSION_ORIGINS` ile değiştirilebilir, boş değer kapatır); hesaplı sunucuda giriş yine
zorunludur. Edge'de sesler, uygulamadaki gibi sunucunun verdiği adresle doğrudan Microsoft'tan alınır; Chrome'da
sunucu üzerinden akar.

## Gizlilik ve sayfaya etkisi

- Eklenti bir sayfaya yalnız siz düğmeye, kısayola ya da sağ tık menüsüne bastığınızda erişir (`activeTab`); diğer
  sayfaları görmez. Dışarı yalnız okunan metni gönderir: TTS API'de Microsoft'un ses servisine ya da bağladığınız Reader
  sunucusuna. Sunucu oturumu sayfalara verilmez; yalnız eklentinin gizli ses sayfası kullanır.
- Sayfanın yapısını değiştirmez: kelime vurgusu CSS Highlight API ile çizilir; kontrol çubuğu ve paragraf kutusu sayfanın
  gövdesi dışında, kendi gölge DOM'unda durur ve sitenin stilleriyle karışmaz. Okuma bitirilince ikisi de kaldırılır.

## Sınırlar

- Tarayıcının kendi sayfalarında (`chrome://`, `edge://`), eklenti mağazalarında ve tarayıcının PDF görüntüleyicisinde
  eklentiler çalışamaz; düğmede "!" görünür.
- Çerçeve (iframe) içindeki metin okunmaz.
- Sayfa yenilenmeden başka bir habere geçen sitelerde düğmeye yeniden basın.

## Geliştirme

- Kaynak: okuma, bölme, vurgu ve hız eşlemesi `reader-core/reader-tts.js`, TTS API motoru
  `reader-core/reader-cloud-speech.js`, sunucu/Edge istemcisi `local/speech-client.js` + `local/edge-speech.js`
  (uygulamayla ortak); `extension/core/` yalnız bunların kopyasıdır, elle düzenlenmez. Makale çıkarımı
  `extension/article.js`, sayfadaki oynatıcı ve kontrol çubuğu `extension/player.js`, gizli ses sayfası
  `extension/speech.js`, sunucu ve giriş `extension/account.js` + `options.*`, araç çubuğu/kısayol/menü ve oturum
  ödünç verme `extension/background.js`.
- Test: `node --test tests/extension.test.cjs` (kopyalama adımını kendisi çalıştırır; Chromium'da haber benzeri bir
  sayfada makale çıkarımı, sırayla okuma, vurgu, seçimden başlama, kontroller ve ses kaynağı seçimi); sunucunun eklenti
  izni `local/account-api.test.js`'te, JavaScript belirtecinin edge-tts ile aynılığı `local/edge-speech.test.mjs`'te.
