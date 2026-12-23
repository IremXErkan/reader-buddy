@AGENTS.md

## OCR / metin katmanı test akışı (kullanıcı isteği 2026-10-24)

- Her OCR veya metin katmanı değişikliğinde 10–12 sayfalık (en çok) test PDF'leri (bütün kitabı veya uzun setleri koşma; plan kapısı/tam test yalnız çok gerekliyse) (taranmış + vektör, ilgili diller) oluştur; kalıcı yer: depo kökündeki `ocr-tests/` (git dışı, `.git/info/exclude`). Geçici dizine koyma, oturum bitince silinir.
- Oluşturduğun test PDF'lerini ve metinli çıktılarını kullanıcıya gönder (SendUserFile) ve Local sürüme yükle (Local'i başlat).
- Kullanıcı Local'de inceler: onaylarsa bir sonraki adıma geç; hata görürse ekran görüntüsündeki hatayı incele, **kök nedeni** bul, aynı nedenin yol açabileceği diğer hataları öngör ve genel olarak düzelt (tek sayfaya özel yama yapma), sonra yine test PDF'lerini gönder.
