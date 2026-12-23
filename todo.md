# Reader iş listesi

Güncel durum 21 Aralık 2026 itibarıyla kod ve mevcut testlerle karşılaştırıldı. Ayrıntılı sözleşmeler [contracts.md](docs/agents/contracts.md), geçmiş ölçümler [incident-log.md](docs/agents/incident-log.md) içindedir. Eski planların bağlamı Git geçmişinde korunur. Bu liste yeni işlerin önceliklendirilmesi içindir.

## Tamamlanan temel işler

- [x] Kitap wikisi, kaynak alıntıları, maddeler arası bağlantılar ve seri kapsamı.
- [x] Kurgu için okuma konumuna göre wiki ve harita filtreleri, sınırı elle değiştirme.
- [x] Tek geçişte wiki ve kavram haritası üretimi, kitaplar arası bağlar ve kayıtlı harita sürümleri.
- [x] Wiki maddeleri için tam sayfa (bilgi kutusu, hikâye, bağlar, çizim) ve serinin ciltlerini birleştiren ortak wiki; “Bitirdiğin son kitap” sınırı.
- [x] Ders ve genel kültür konu fihristi, kaynaklı fiziksel özellikler, belirsiz türleri yeniden araştırma.
- [x] Okuyucuda kalıcı sohbetler, seçili metin, kaynak bağlantıları ve kitap/kütüphane kapsamı.
- [x] Kişisel yapay zekâ hesap bağlantıları, sağlayıcı/model seçimi ve kullanıcıya özel kayıtlar.
- [x] Kitap ve kasa araçları, web araştırması, MCP sunucusu ve Obsidian dışa aktarımı.
- [x] PDF/EPUB okuyucu, sesli okuma, ayraç, cihazlar arası konum ve metin katmanı kuyruğu.
- [x] SQLite, PDF işçi havuzu, hız sınırları ve otomatik VPS dağıtımı.

## Açık işler

### Doğrulama ve bakım

- [ ] Farklı kitaplarda üretilen wiki ve harita kalitesini gerçek model çıktılarıyla karşılaştır. Özellikle spoiler sınırları ve kaynaklı fiziksel özellikleri incele.
- [ ] Bağlam stratejilerinin karşılaştırmasını aynı kitap ve modelle ölç.
- [ ] EPUB sayfalamayı Calibre ile ve farklı gerçek kitaplarda insan değerlendirmesiyle karşılaştır. [Sayfalama tasarımı](docs/epub-pagination-design.md) mevcut doğrulama sınırlarını açıklar.
- [ ] OCR ve Düz Metin aktarımında yeni bir sapma görülürse kaynağın konum ve boyut verilerini inceleyip genel nedeni düzelt. Eski vaka kayıtları [olay günlüğünde](docs/agents/incident-log.md).
- [ ] Büyük dosyaları ihtiyaç çıktıkça sorumluluklarına göre sadeleştir. Önceki kapasite ölçümleri [olay günlüğünde](docs/agents/incident-log.md).

### Kişisel notlar

- [x] Model çağrılarını izleme ekranı (`/calls`): solda çağrı listesi, sağda akan çıktı, altta oturuma soru kutusu.
- [x] “3. kitapta Voldemort'u kaçırmışsın” yazınca model ilgili okuma oturumlarını bulup düzelttirir, wiki dönen maddelerle güncellenir ve değişen maddenin sayfası yeniden yazılır (`wiki-remarks.service.js`).
- [ ] Atlanan adları her parçadan sonra kendiliğinden sor, `sameArticles` çiftlerini kanıtsız uygulama (kullanıcı onayı bekliyor; `incident-log.md`).
- [ ] `/calls` listesinde satırın ne olduğu belli değil: sayfayı yazan çağrı yalnız maddenin adını taşıyor, kullanıcı “Voldemort”u her kitapta çıkacak bir adım sandı. Öneri: “Sayfa: Voldemort” gibi adlar ve her çağrıya bir satır açıklama (kullanıcı onayı bekliyor).
- [x] Wiki ve harita ekranlarının metinlerini sözlüğe taşı (`tr.js`, `en.js`).
- [ ] Kişisel notları wiki maddelerine ekleme ve düzenleme deneyimini tasarla.
-

## Karar bekleyen planlar

- [Bulut eşitleme taslağı](docs/cloud-sync-plan.md) PostgreSQL, nesne depolama ve kimlik bilgisi eşitlemesi öneriyor. Mevcut depolama SQLite ve yerel disktir. Planın tümü uygulanmış kabul edilmemeli.
- Model kotası dolduğunda otomatik bekleme ve kendiliğinden devam etme davranışı ayrıca doğrulanmalı. Mevcut duraklatma ve kayıtlı parçaları yeniden kullanma akışı bulunuyor.
- Gerçek abonelik sağlayıcılarının tümünde uçtan uca bağlantı ve kota davranışını gerektiğinde ayrı ayrı doğrula.

## Belge düzeni

- [Günlük](günlük.md) tarihsel çalışmaları korur.
- Yeni teknik sınırlar için olay günlüğünü, değişen sözleşmeler için `contracts.md` dosyasını güncelle.
