# Tasarım Belgesi ve Uygulama Planı: Tek Okumalı Kitap Wikisi + Kavram Haritası & Minimal MCP

> **Tarihsel tasarım ve uygulama kaydı** Tek geçişli wiki/harita, spoiler filtresi ve MCP uygulandı. Güncel araç kullanımı ve bağlam seçenekleri için [sözleşmelere](../agents/contracts.md) ve kodda wiki servislerine bakın. Aşağıdaki kararlar ilk tasarımın gerekçelerini korur.

**Durum:** Onaylandı ve Uygulamaya Hazır (2026-12-21)

---

## 1. Mimari Karar Kayıtları (ADR)

### ADR-001: Tek İngilizce Prompt Modülü + `language` Değişkeni
- **Bağlam:** Sistem prompt'ları `library-agent.service.js`, `wiki.service.js` ve `edition-links.service.js` içine dağınık ve sabit Türkçe yazılmıştı.
- **Karar:** Tüm Wiki ve Harita sistem prompt'ları tek okunabilir dosyada (`local/src/services/ai/wiki/prompts.js`) İngilizce olarak toplanır. Her prompt `language` parametresi (varsayılan `'Türkçe'`) alır ve çıktının seçilen dilde üretilmesine güçlü vurgu yapar; özel adlar ve teknik terimler özgün hali korunarak yazılır. Arayüzden prompt düzenlenmez; kullanıcı yalnızca üretim anında çıktı dilini seçer.
- **Sözleşme:** Mevcut test paketi (`local/reader-wiki.test.js`, `local/library-wiki.test.js`) girdi yükünü `JSON.parse(prompt.split('\n').at(-1))` ile okuduğu için, her prompt'ta serileştirilmiş JSON yükü daima **son satır** olarak bırakılır.
- **Önbellek geçersizleştirme:** `language` ve `PROMPT_SCHEMA_VERSION` dört anahtara birden dahil edilir: `contentSigFor` (`library.service.js`), `library_notes.digest` (`library.service.js`), `modularLookupKey` ve `wikiScope.key` (`wiki.service.js`).

### ADR-002: Tek Geçişli (1× Input Token) Çift-Amaçlı `wiki + map` Çıktısı ve Stateless Parçalar
- **Bağlam:** Önceki mimaride Atlas ve Kitap Wikisi aynı kitabı iki ayrı LLM hattında okuyarak 2× input token harcıyor, Atlas düz bölüm notlarından sahte *"Haritadan wiki"* (`atlasDocToWiki`) türetiyordu. Uzun `singleSession: true` oturumu ise Pi'de `appendContextEdit` ile KV cache'i bozuyor, Gemini Pro (`agy` ACP) tarafında ham kitap parçalarını sunucu belleğinde biriktiriyordu.
- **Reddedilen alternatif ("Önce Wiki, sonra Wiki'den Harita türet"):** Kitap Wikisi ansiklopedik (karakter/nesne/mekân), Kavram Haritası ise kitaplar arası köprü (büyük temalar + dönüm noktası olaylar) odaklıdır. Haritayı yalnız Wiki başlıklarından türetmek *"kopyanın kopyası"* kalite kaybı yaratır.
- **Karar:**
  - Her kitap parçası `createPromptRunner(..., { singleSession: false, wikiTools: false })` ile sıcak süreçte ama **temiz oturumda** (lineer $O(N)$ maliyet, sıfır ACP şişmesi, sabit sistem prompt'u KV cache uyumu) okunur.
  - Alt-doğrusal `chunkLimitForModelLimits` ölçeklemesi korunur.
  - Her parça tek JSON'da iki ayrı ama birbirine köprülü çıktı verir:
    - `wiki.groups`: Modüler kitap ansiklopedisi (`articles → paragraphs [{ text, source, quote }]` + `[[Madde]]` iç bağları).
    - `map`: Harita gözüyle çıkarılan `themes` (büyük ortak temalar) ve `concepts` (tekil olay/kavramlar, isteğe bağlı `wikiArticle` köprüsüyle).
  - Tek okuma gerçek modüler wiki kaydını `reader_wikis` (`scope = 'unified:' + bookId`) tablosuna doğrudan yazar; sahte `atlasDocToWiki` kaldırılır.

### ADR-003: EPUB Bölüm-İçi (`sectionRatio`) & PDF Sayfa Uyumlu Seri Spoiler Çubuğu
- **Bağlam:** Bağımsız eleştiri 3 sessiz spoiler hatasını ortaya çıkardı: (1) `readerPosition.locator.ratio` bölüm içi (`0..1`), `pos.ratio` tüm kitap yüzdesi (`0..1`) olduğundan aktif bölümde yanlış karşılaştırma yapılıyordu; (2) `reader-app.js` üretimde `readerPosition.totalPages` hiç yazmadığından reflow sayfa numarası sahte `totalChars/1800` tahminiyle kıyaslanıp kitabı tamamen açıyordu; (3) `library.service.js:489` bölüm uzunluğunu bölmeden önce ekleyip tüm alıntıları bölüm sonuna atıyordu.
- **Karar:**
  - Her konum nesnesi (`pos`) EPUB için `{ section, sectionChar, sectionRatio, ratio, page, pdf: false }`, PDF için `{ page, ratio, pdf: true }` taşır.
  - `isWikiPosVisible` aktif bölümde `sectionChar` / `sectionRatio` değerlerini okuyucunun `locator.{ section, char, ratio }` verisiyle karşılaştırır (`locator` yoksa `progress / 100` ↔ `pos.ratio` yedeğine düşer); `totalPages` tahminine bağımlılık kaldırılır.
  - `seriesInfo` alt başlıklı serileri (`Harry Potter 1 - ...`, `Vol. 2: ...`, `Book 3`) destekleyecek biçimde genişletilir; ayrıca seri gruplamada LLM/başlık önek eşleşmesi (`Harry Potter and the Cursed Child`) desteklenir.
  - **Kurgu dışı** kitaplar spoiler limitinden her zaman muaftır. **Kurgu** kitap ve seriler tek bir **Seri İlerleme Çubuğu**yla kontrol edilir. Haritada **"Spoiler korumalı harita"** anahtarı açıldığında kavramlar, büyük temalar (`earliestPos`) ve çapraz bağlantılar (**her iki ucu birden**) `filterLibraryMapForSpoilers` ile filtrelenir.

### ADR-004: Sıfır Ek Bağımlılıklı, Tam-Fonksiyonlu Stdio MCP Sunucusu (`local/mcp-server.js`)
- **Bağlam:** `local/package.json` içinde `@modelcontextprotocol/sdk` yok. Ayrıca MCP ayrı bir süreç olduğundan (1) yerel UID `'local_user'` olmalı (`local/firebase-auth.js:195`), (2) `createBookStore`'un 10 dk bellek önbelleği canlı okuma konumunu kaçırır, (3) ikinci bir `qmd-worker.mjs` çatallamak LlamaCpp/SQLite kilit çakışması yaratır, (4) `dotenv` v17 `stdout` çıktısı JSON-RPC çerçevesini bozar.
- **Karar:** Saf Node.js (`node:sqlite` + `node:readline`) ile standart MCP JSON-RPC 2.0 (NDJSON stdio) sunucusu yazılır. `dotenv({ quiet: true })`, tüm tanılama logları `stderr`'e, doğrudan taze SQLite sorguları (ek WAL worker olmadan), varsayılan `--uid local_user` (+ `READER_MCP_UID`), kilit çakışmasız FTS5 + SQLite arama.
- **Sunulan yüzey:**
  - **4 Araç:** `list_books`, `search_library`, `get_book_wiki`, `get_concept_map`.
  - **2 Kaynak:** `reader://library/index`, `reader://book/{id}/wiki`.

---

## 2. Review Focus (Yüksek Riskli Uç Durumlar)
1. **Eski `books.data` kayıtlarında `locator` olmaması:** `normalizeBookCutoff` `locator → readerPosition.chapterIndex/scrollRatio → progress/100 → globalPage/pageIndex` sırasıyla güvenli düşüş yapar.
2. **Aktif EPUB bölümünde bölüm-içi spoiler sızıntısı:** Bölüm 5'in %30'undayken %20'deki paragraf görünür, %80'deki paragraf gizlenir.
3. **Çapraz kitap bağlantı sızıntısı:** Kitap 3'teyken Kitap 2 → Kitap 6 bağlantısı ve yalnızca Kitap 6–7'de geçen tema düğümü spoiler korumalı haritada gizlenir.
4. **Dil değişiminde önbellek atlaması:** Aynı kitaplar için dil `Türkçe` → `English` değiştiğinde `contentSig` ve `digest` değişip yeniden üretim tetikler.
5. **MCP stdout temizliği & yerel UID:** `node local/mcp-server.js` başlatıldığında `stdout`'ta tek bir non-JSON satır oluşmaz; `'local_user'` + sahipsiz (`user_id IS NULL`) kitaplar eksiksiz döner.

---

## 3. Uygulama Fazları ve Dosya Haritası

- **Faz 1 — Prompt Merkezi, Dil Değişkeni ve Tek-Pass Stateless Hat:**
  - Yeni: `local/src/services/ai/wiki/prompts.js`
  - Güncelle: `local/src/services/ai/wiki/library-agent.service.js`, `local/src/services/ai/wiki/library.service.js`, `local/src/services/ai/wiki/wiki.service.js`, `local/src/services/ai/wiki/edition-links.service.js`, `local/src/controllers/ai-wiki.controller.js`
  - Doğrulama: `node --test local/library-wiki.test.js local/reader-wiki.test.js`
- **Faz 2 — Doğru EPUB/PDF Konum Matematiği, Seri Gruplama ve Harita Spoiler Filtresi:**
  - Güncelle: `reader-core/wiki-sources.js`, `reader-core/wiki-filter.js`, `local/src/services/ai/wiki/wiki.service.js`, `local/src/services/ai/wiki/library.service.js`
  - Test ekle: `tests/reader-core/wiki-spoiler-filter.test.mjs`
  - Doğrulama: `node --test tests/reader-core/wiki-spoiler-filter.test.mjs local/reader-wiki.test.js local/library-wiki.test.js`
- **Faz 3 — Sade 3 Parçalı Harita Kartı, Dil Seçici, Seri Spoiler Çubuğu ve Harita Anahtarı (UI):**
  - Güncelle: `frontend/src/components/wiki/WikiWorkspace.jsx`, `frontend/src/styles/app.css`, `frontend/src/i18n/tr.js`, `reader-core/wiki-library.js`, `reader-core/wiki-map.js`, `reader-core/reader-wiki.js`
  - Doğrulama: `npm --prefix frontend run build` + `node --test local/library-wiki.test.js local/reader-wiki.test.js local/server-assets.test.js` + Orca tarayıcı canlı doğrulaması.
- **Faz 4 — Obsidian Kasası Tam Paragraf & `[[wikilink]]` Koruması:**
  - Güncelle: `local/src/services/ai/wiki/overlay.service.js`, `local/src/services/ai/vault/obsidian.service.js`
  - Doğrulama: `node --test local/library-wiki.test.js local/library-store.test.js`
- **Faz 5 — Minimal Tam-Fonksiyonlu Stdio MCP Sunucusu:**
  - Yeni: `local/mcp-server.js`, `local/mcp-server.test.js`
  - Doğrulama: `node --test local/mcp-server.test.js` + gerçek stdio el sıkışma/araç/kaynak çağrısı.
