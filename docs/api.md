# Ink Reader REST API

Tarayıcı ile sunucu arasındaki bütün adresler. Yol tanımları `local/src/routes/` içinde, her birinin işi `local/src/controllers/` içindedir. Bir yol eklenir, silinir veya yanıtı değişirse bu dosya da güncellenir.

- [Bir istek nasıl işlenir](#bir-istek-nasıl-işlenir)
- [Ortak kurallar](#ortak-kurallar)
- [1. Ayar ve oturum](#1-ayar-ve-oturum)
- [2. Kitaplar](#2-kitaplar)
- [3. Raflar ve sıralama](#3-raflar-ve-sıralama)
- [4. Okuma konumu ve yer işareti](#4-okuma-konumu-ve-yer-işareti)
- [5. Notlar](#5-notlar)
- [6. Kitap içeriği ve arama](#6-kitap-içeriği-ve-arama)
- [7. Metin katmanı (OCR) ve EPUB](#7-metin-katmanı-ocr-ve-epub)
- [8. Sesli okuma](#8-sesli-okuma)
- [9. Yapay zekâ hesapları](#9-yapay-zekâ-hesapları)
- [10. Sohbet](#10-sohbet)
- [11. Karakterler](#11-karakterler)
- [12. Wiki](#12-wiki)
- [13. Kütüphane haritası](#13-kütüphane-haritası)
- [14. Model çağrıları](#14-model-çağrıları)
- [15. Yönetim](#15-yönetim)
- [16. Ev işçisi](#16-ev-işçisi)
- [Eski adresler](#eski-adresler)

## Bir istek nasıl işlenir

```
Tarayıcı ──HTTPS──> nginx ──> Express
   Route        hangi adres, hangi metot?
   Middleware   kim soruyor (Firebase token), çok mu istek attı?
   Controller   veri doğru mu? kitap bu kişinin mi?
   Service      ağır iş: yapay zekâ, OCR, ses
   Model        SQLite'tan oku veya yaz
Tarayıcı <── durum kodu + JSON
```

Örnek, bir kitabın adını değiştirmek:

```http
PATCH /api/books/book_123
Authorization: Bearer <Firebase ID token>
Content-Type: multipart/form-data

title=Sapiens
```

```http
200 OK
{ "id": "book_123", "title": "Sapiens", "libraryType": "book", ... }
```

## Ortak kurallar

**Metotlar:** `GET` okur, `POST` oluşturur veya bir iş başlatır, `PUT` bir değerin yerine yenisini koyar, `PATCH` yalnız gönderilen alanları değiştirir, `DELETE` siler.

**Giriş:** Tabloda aksi yazmıyorsa `Authorization: Bearer <token>` gerekir. Sunucu token'ı Firebase ile doğrular ve kullanıcıyı ondan öğrenir; istemcinin gönderdiği bir kullanıcı kimliğine bakmaz.

**Sahiplik:** Başkasının kitabı `403` değil `404` döner. Böylece o kitabın var olduğu da belli olmaz.

**Hata biçimi:** Her hata aynı biçimdedir: `{ "error": "Kullanıcıya gösterilecek açıklama" }`. Bazılarında ayrıca `code` bulunur.

| Kod | Anlamı | Örnek |
|---|---|---|
| `200` | Başarılı | Kitap listesi |
| `201` | Oluşturuldu | Yeni not, yeni sohbet |
| `202` | Kabul edildi, iş arka planda sürüyor | OCR, harita, çizim |
| `204` | Başarılı, gövde yok | Not silindi |
| `400` | Gönderilen veri hatalı | Boş not, geçersiz sayfa |
| `401` | Giriş yapılmamış | Token yok veya geçersiz |
| `403` | Giriş var, izin yok | Yönetici olmayan hesap |
| `404` | Yok veya bu kişiye ait değil | Başkasının kitabı |
| `409` | Şu anki durumla çakışıyor | Başka cihazda daha yeni konum var |
| `413` | Dosya çok büyük | Yükleme sınırı aşıldı |
| `415` | Dosya türü desteklenmiyor | `.docx` yüklemek |
| `422` | Dosya işlenemedi | Bozuk EPUB |
| `429` | Çok fazla istek | `Retry-After` ne kadar bekleneceğini söyler |
| `500` / `503` | Sunucu hatası / özellik kapalı veya meşgul | |

**İstek sınırları** (hesap başına, dakikada): yükleme 30, arama 30, sesli okuma 60, OCR isteği 20, EPUB 12, yapay zekâya soru 20.

**Akan yanıt (NDJSON):** Sohbet, arama ve ses yanıtı tek parça gelmez. Her satır ayrı bir JSON nesnesidir; tarayıcı satırları geldikçe gösterir. Tarayıcı bağlantıyı kapatırsa sunucu işi durdurur.

## 1. Ayar ve oturum

| İstek | Ne yapar | Yanıt |
|---|---|---|
| `GET /api/runtime-config` | Sitenin hangi özellikleri açık? Giriş istemez. | `{ mode, pipelineVersion, personalAI?, speech, authEnabled }` |
| `GET /api/firebase-config` | Giriş ekranının Firebase ayarı. Giriş istemez, gizli bilgi içermez. | Firebase web ayarı |
| `POST /api/auth/asset-session` | Kapak ve PDF gibi dosyalar için 3 saatlik imzalı çerez verir. `<img>` etiketi `Authorization` başlığı gönderemediği için gerekir. | `{ expiresAt }` |
| `DELETE /api/auth/asset-session` | O çerezi siler (çıkışta). | `{ success }` |
| `GET /uploads/*` | Kitap dosyası veya kapak. Yalnız sahibine açılır. | Dosya |

Hesap açma ve giriş için ayrı bir adres yoktur; bunu tarayıcı doğrudan Firebase ile yapar.

## 2. Kitaplar

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `GET /api/books` | Kullanıcının bütün kitapları | | Kitap dizisi |
| `POST /api/books` | Kitap yükler | Form: `bookFile`, `title`, `coverBlob?`, `toc?`, `libraryType?` | `{ success, book }` |
| `GET /api/books/:id` | Tek kitap, içindekilerle | | Kitap |
| `PATCH /api/books/:id` | Adı, kapağı, türü, rafı veya Okunacaklar işaretini değiştirir | Form: `title?`, `coverBlob?`, `removeCover?`, `libraryType?`, `libraryShelfId?`, `libraryToRead?` | Güncel kitap |
| `DELETE /api/books/:id` | Kitabı dosyalarıyla siler | | `{ success }` |
| `POST /api/books/classify` | Türü boş kitapların türünü bulur, bir istekte en çok 12 | | `{ classified, remaining }` |
| `PUT /api/books/finished` | Kitapları okundu veya okunmadı işaretler | `{ finished: [id], unfinished: [id] }` | `{ finishedAt }` |

Yüklenen dosya `.epub`, `.pdf`, `.html`, `.htmlz` veya `.zip` olmalı; değilse `415`.

## 3. Raflar ve sıralama

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `GET /api/books/shelves` | Rafları listeler | | `[{ id, name }]` |
| `POST /api/books/shelves` | Raf açar; aynı ad varsa onu döndürür | `{ name }` (1–80 karakter) | `{ id, name }` |
| `DELETE /api/books/shelves/:shelfId` | Rafı siler, içindeki kitaplar kalır | | `{ ok }` |
| `GET /api/books/order` | Kütüphanenin sıralaması | | `{ librarySort, libraryOrder }`, hiç kaydedilmediyse `{}` |
| `PUT /api/books/order` | Sıralamayı kaydeder; bütün cihazlarda aynı olur | `{ librarySort: "recent" \| "added" \| "title" \| "custom", libraryOrder?: [id] }` | Kaydedilen |

## 4. Okuma konumu ve yer işareti

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `PUT /api/books/:id/progress` | Kalınan yeri kaydeder | `{ progress, chapterIndex, pageIndex, readerPosition, sync }` | `{ success, revision, updatedAt }` |
| `DELETE /api/books/:id/progress` | İlerlemeyi sıfırlar; notlar ve yer işareti kalır | | `{ position }` |
| `PUT /api/books/:id/bookmark` | Yer işareti koyar, `null` ise kaldırır | `{ bookmark }` | `{ success, bookmark }` |

**İki cihaz sorunu:** Her kaydın bir sürüm numarası (`revision`) vardır. Telefonda 80. sayfadayken bilgisayarda açık kalan eski sekme 20. sayfayı kaydetmek isterse sunucu `409` ve `code: "position-conflict"` ile yeni konumu döndürür. Eski konum yenisinin üzerine yazılmaz.

## 5. Notlar

REST'e en sade örnek; dört işlemin dördü de var (CRUD).

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `POST /api/books/:id/notes` | Not oluşturur | `{ quote, text, position }` | `201` + not |
| `GET /api/books/:id/notes` | Kitabın notları, en yenisi önce | | `200` + dizi |
| `PATCH /api/books/:id/notes/:noteId` | Notun metnini değiştirir | `{ text }` | `200` + not |
| `DELETE /api/books/:id/notes/:noteId` | Notu siler | | `204` |
| `GET /api/books/notes` | Bütün kitapların notları (Notlarım sayfası) | | `{ notes, shelves }` |

Alıntı ve metin en çok 4000 karakterdir; boş veya uzunsa `400`.

## 6. Kitap içeriği ve arama

| İstek | Ne yapar | Yanıt |
|---|---|---|
| `GET /api/books/:id/pdf` | PDF'in bilgileri | PDF bilgisi |
| `GET /api/books/:id/pdf/pages/:page` | Bir sayfanın metni ve yerleşimi | Sayfa verisi |
| `GET /api/books/:id/layout` | EPUB'un sayfalama paketi. Hazır değilse arka planda üretilir. | Paket, `202` hazırlanıyor, `422` işlenemedi |
| `GET /api/books/:id/epub/*` | EPUB arşivinin içinden tek dosya (bölüm, görsel) | Dosya |
| `GET /api/books/:id/search?q=...` | Kitap içinde arar | NDJSON: bulunanlar geldikçe |

## 7. Metin katmanı (OCR) ve EPUB

Taranmış PDF'te seçilebilir metin yoktur. Akış: metinsiz PDF → metinli PDF → EPUB.

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `GET /api/books/:id/text-layer` | İşlerin durumu ve seçenekler | | `{ jobs, edition, capabilities, source, epub }` |
| `POST /api/books/:id/text-layer` | Metin okuma işini kuyruğa koyar | `{ tier: "low" \| "mid" \| "high", place, pages: "all" \| "3" \| "2-5", language, regenerate }` | `202` + iş |
| `DELETE /api/books/:id/text-layer/jobs/:jobId` | Bir işi durdurur | | Güncel durum |
| `DELETE /api/books/:id/text-layer/jobs` | Kitabın işlerini durdurur | | Güncel durum |
| `DELETE /api/books/:id/text-layer` | Üretilen metinli PDF ve EPUB'u siler, asıl PDF kalır | | Güncel durum |
| `POST /api/books/:id/epub` | PDF'ten EPUB üretir | | EPUB kaydı |

## 8. Sesli okuma

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `GET /api/speech/voices` | Kullanılabilir sesler | | `[{ name, locale }]` |
| `GET /api/speech/connection` | Ses servisine ulaşılıyor mu? | | Bağlantı durumu |
| `POST /api/speech` | Metni sese çevirir | `{ text, voice, rate }` | NDJSON: ses parçaları ve hangi kelimenin okunduğu |

Tarayıcı eklentisi de bu üç adresi kullanır; başka köken (CORS) yalnız burada ve yalnız eklentiye açıktır.

## 9. Yapay zekâ hesapları

`/api/ai` altındaki her istek sitenin kendi sayfasından gelmeli ve `X-Reader-AI: 1` başlığını taşımalıdır; yoksa `403`. Bu, başka bir sitenin kullanıcının hesabıyla model çalıştırmasını engeller. `:provider` örneğin `gemini` olur.

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `GET /api/ai/accounts` | Bağlı hesaplar ve modelleri | | Hesaplar |
| `POST /api/ai/accounts/:provider/connect` | Hesap bağlamayı başlatır | `{ method?, add? }`; `add: true` kullanılanın yanına bir hesap daha ekler | NDJSON: giriş bağlantısı ve adımlar |
| `POST /api/ai/accounts/:provider/confirm` | Girişte verilen kodu iletir | `{ flow, code }` | `{ done }` |
| `POST /api/ai/accounts/:provider/switch` | Bekleyen bir hesabı kullanılanın yerine koyar; o sağlayıcıda iş sürerken 409 | `{ account }` | Sağlayıcının durumu |
| `DELETE /api/ai/accounts/:provider` | Hesabın bağlantısını keser; `?account=n` bekleyen bir hesabı kaldırır | | `{ done }` |

## 10. Sohbet

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `GET /api/ai/chats` | Sohbetleri listeler | | `{ chats, books }` |
| `POST /api/ai/chats` | Sohbet açar | `{ title?, bookId?, provider?, model?, scopeMode?, spoilerMode? }` | `201` + `{ chat }` |
| `GET /api/ai/chats/:chatId` | Sohbeti mesajlarıyla getirir | | Sohbet |
| `PATCH /api/ai/chats/:chatId` | Adını veya ayarını değiştirir | Değişen alanlar | `{ chat }` |
| `DELETE /api/ai/chats/:chatId` | Sohbeti siler | | `{ chats }` |
| `POST /api/ai/chats/ask` | Modele soru sorar | `{ provider, model, chatId, question, bookId?, page?, excerpt?, characterId?, spoilerMode? }` | NDJSON: yanıt yazıldıkça |

Soru en çok 3000, seçili metin en çok 12.000 karakterdir. Hesap bağlı değilse `409`.

## 11. Karakterler

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `GET /api/ai/characters?bookId=...` | Kitapta konuşulabilecek karakterler | | Karakterler ve süren çizim |
| `PATCH /api/ai/characters/:id` | Karakterin sesini değiştirir | `{ voice, bookId }` | `{ character }` |
| `POST /api/ai/characters/drawing` | Karakterin yüzünü çizdirir | `{ characterId, bookId, style: "svg" \| "image", provider, model }` | `202` + `{ drawing }` |
| `GET /api/ai/characters/drawing` | Çizimin durumu | | `{ drawing }` |
| `GET /api/ai/characters/:id/art/:style` | Hazır çizim | | Çizim |

## 12. Wiki

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `GET /api/ai/wikis` | Kayıtlı wikiler | | `{ versions }` |
| `POST /api/ai/wikis` | Bir kitabın wikisini üretir | `{ provider, model, bookId, contextMode? }` | NDJSON: aşamalar, sonda wiki |
| `GET /api/ai/wikis/:bookId/:versionId` | Bir wikiyi açar | | `{ wiki }` |
| `DELETE /api/ai/wikis/:bookId/:versionId` | Bir wikiyi siler | | `{ versions }` |
| `POST /api/ai/wikis/:bookId/pages` | Wikinin uzun sayfalarını yazdırır; `title` ile yalnız o maddeyi (`all`: seride okunmamış ciltler dahil), `about` ile yalnız kitabın kendi sayfasını | `{ provider, model, versionId, title?, all?, about? }` | `202` + iş durumu |
| `GET /api/ai/wikis/work` | Yazma, çizim ve düzeltme işlerinin durumu | | `{ pages, asked, pictures, remark }` |
| `DELETE /api/ai/wikis/work` | Yazmayı durdurur | | İş durumu |
| `POST /api/ai/wikis/:bookId/remarks` | "Burası yanlış" gibi bir düzeltme isteği verir | `{ provider, model, versionId, title?, text }` | `202` + iş durumu |
| `DELETE /api/ai/wikis/remark` | Düzeltme isteğini bırakır | | İş durumu |
| `POST /api/ai/wikis/:bookId/pictures` | Bir maddeye resim çizdirir | `{ title, versionId, provider?, model? }` | `202` + iş durumu |
| `GET /api/ai/wikis/:bookId/pictures?title=...` | Maddenin resmi | | Resim |
| `DELETE /api/ai/wikis/:bookId/pictures?title=...` | Resmi siler | | `{ done }` |

## 13. Kütüphane haritası

Bütün kitapları okuyup aralarındaki bağları çıkaran uzun iş.

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `GET /api/ai/library/status` | Harita ve süren işin durumu | | Durum |
| `POST /api/ai/library/jobs` | Haritayı başlatır **veya kaldığı yerden sürdürür** | `{ provider, model, language, scopes?, fullRebuild? }` | `202` + `{ state }` |
| `PATCH /api/ai/library/jobs` | Süren işin modelini değiştirir | `{ provider, model }` | `{ state }` |
| `DELETE /api/ai/library/jobs` | İşi durdurur; okunan parçalar saklanır | | `{ done }` |
| `POST /api/ai/library/classify` | Kitapların türünü modele sorar | `{ provider, model, web?, retry? }` | `{ kinds }` |
| `DELETE /api/ai/library` | Haritayı siler; iş sürüyorsa `409` | | `{ done }` |
| `GET /api/ai/library/versions` | Eski haritalar | | `{ versions }` |
| `GET /api/ai/library/versions/:versionId` | Eski bir haritayı açar | | `{ version }` |
| `DELETE /api/ai/library/versions/:versionId` | Eski bir haritayı siler | | `{ versions }` |
| `GET /api/ai/library/vault` | Not kasasının (Obsidian biçimi) bilgisi | | `{ vault }` |
| `GET /api/ai/library/vault.zip` | Kasayı indirir | | ZIP |
| `PUT /api/ai/library/search-mode` | Anlamsal aramayı açar veya kapatır | `{ enabled }` | Arama durumu |
| `POST /api/ai/library/search` | Kasada arar | `{ query }` | Sonuçlar |
| `POST /api/ai/library/visual` | Haritadan görsel üretir | `{ bookIds, cutoffs?, provider?, model? }` | Görsel |

## 14. Model çağrıları

| İstek | Ne yapar | Gönderilen | Yanıt |
|---|---|---|---|
| `GET /api/ai/calls` | Son model çağrıları (en çok 30 günlük) | | `{ calls }` |
| `GET /api/ai/calls/:id` | Bir çağrıyı canlı izler | | NDJSON |
| `POST /api/ai/calls/:id/ask` | Biten bir çağrının konuşmasına soru ekler | `{ text }` | `202` + `{ id }` |

## 15. Yönetim

`/api/admin/me` dışındakiler yalnız yönetici hesaplara açıktır; diğerleri `403` ve `code: "admin-required"` alır.

| İstek | Ne yapar | Gönderilen |
|---|---|---|
| `GET /api/admin/me` | Bu hesap yönetici mi? | |
| `GET /api/admin/summary` | Hesaplar, disk kullanımı, kuyruk | |
| `GET /api/admin/accounts/:uid/books` | Bir hesabın kitapları ve boyutları | |
| `POST /api/admin/accounts/:uid/access` | Hesabı kapatır veya açar | `{ blocked }` |
| `DELETE /api/admin/accounts/:uid` | Hesabı bütün verisiyle siler; yönetici kendini silemez | |
| `DELETE /api/admin/books/:id` | Bir kitabı siler | |
| `GET /api/admin/firebase/users` | Firebase kullanıcıları (`search`, `pageToken`) | |
| `POST /api/admin/firebase/users/:uid/disabled` | Firebase girişini kapatır veya açar | `{ disabled }` |
| `POST /api/admin/firebase/users/:uid/revoke` | Kullanıcının açık oturumlarını sonlandırır | |

## 16. Ev işçisi

Ağır OCR işini evdeki güçlü bir bilgisayarın yapması için. Ev bilgisayarı sunucuya bağlanıp iş sorar; evde port açılmaz. Kullanıcı girişi yerine `WORKER_SECRET` ister. Bu ayar yoksa adresler `503` döner.

| İstek | Ne yapar |
|---|---|
| `GET /api/compute/text-layer/jobs` | Sıradaki işi alır; iş yoksa `204` |
| `GET /api/compute/text-layer/jobs/:id/input` | İşin PDF'ini indirir |
| `POST /api/compute/text-layer/jobs/:id/progress` | İlerlemeyi bildirir |
| `POST /api/compute/text-layer/jobs/:id/partial` | Biten sayfaları gönderir |
| `POST /api/compute/text-layer/jobs/:id/complete` | İşi bitirir |
| `POST /api/compute/text-layer/jobs/:id/fail` | Hatayı bildirir |
| `GET /api/compute/queue` | Kuyruğu gösterir |
| `POST /api/compute/queue/retry` | Başarısız işleri yeniden sıraya koyar |

## Eski adresler

Aynı işi yapan eski `POST` adresleri hâlâ çalışır. Yeni kodda sağdaki kullanılır.

| Eski | Yeni |
|---|---|
| `POST /api/ai/chats/list` | `GET /api/ai/chats` |
| `POST /api/ai/chats/get` | `GET /api/ai/chats/:chatId` |
| `POST /api/ai/chats/create` | `POST /api/ai/chats` |
| `POST /api/ai/chats/update` | `PATCH /api/ai/chats/:chatId` |
| `POST /api/ai/chats/delete` | `DELETE /api/ai/chats/:chatId` |
| `POST /api/ai/wiki/list` | `GET /api/ai/wikis` |
| `POST /api/ai/wiki/saved` | `GET /api/ai/wikis/:bookId/:versionId` |
| `POST /api/ai/wiki/delete` | `DELETE /api/ai/wikis/:bookId/:versionId` |
| `POST /api/ai/library/status` | `GET /api/ai/library/status` |
| `POST /api/ai/library/start` | `POST /api/ai/library/jobs` |
| `POST /api/ai/library/model` | `PATCH /api/ai/library/jobs` |
| `POST /api/ai/library/cancel` | `DELETE /api/ai/library/jobs` |
| `POST /api/ai/library/delete` | `DELETE /api/ai/library` |
| `POST /api/ai/library/vault` | `GET /api/ai/library/vault` |
| `POST /api/ai/library/search-mode` | `PUT /api/ai/library/search-mode` |
| `POST /api/ai/:provider/connect` | `POST /api/ai/accounts/:provider/connect` |
| `POST /api/ai/:provider/confirm` | `POST /api/ai/accounts/:provider/confirm` |
| `POST /api/ai/:provider/switch` | `POST /api/ai/accounts/:provider/switch` |
| `POST /api/ai/:provider/disconnect` | `DELETE /api/ai/accounts/:provider` |
| `POST /api/ai/:provider/ask` | `POST /api/ai/chats/ask` |
| `POST /api/ai/:provider/wiki` | `POST /api/ai/wikis` |
