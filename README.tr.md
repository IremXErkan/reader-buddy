# Reader Buddy

[English README](README.md)

Reader Buddy, kendi EPUB ve PDF kitaplarınızı okuduğunuz bir web uygulamasıdır. Kaldığınız yeri cihazlar arasında korur, kitabı sesli okur, taranmış sayfaları aranabilir yapar ve okuduğunuz yeri dikkate alarak kitap hakkındaki soruları yanıtlar. SE 3355 Web Programming dersinin final projesidir. Arayüzde uygulamanın çalışma adı olan *Ink Reader* görünür.

![Kütüphane](docs/screenshots/library.png)

## Yerelde çalıştırma

Node.js 22.19 veya üstü 22.x ya da 24+ gerekir. Depo kökünde:

```bash
npm --prefix local ci
npm --prefix frontend ci
npm --prefix frontend run build
npm --prefix local start
```

Ardından <http://localhost:3000> adresini açın. Firebase veya `.env` gerekmez; ayar yoksa tek kullanıcılı yerel mod çalışır. Bu modda giriş yoktur ve sunucu yerel ağdan da erişilebilir; yalnız kendi bilgisayarınız için başa `HOST=127.0.0.1` ekleyin.

## Belgeler

- [REST API](docs/api.md)
- [Günlük](günlük.md): her push için zorunlu değişiklik kaydı
- [Commit geçmişi](docs/commit-history.md)
- [Hata günlüğü](docs/agents/incident-log.md)
- [Sunucuya kurulum](vps/README.md)

## Ekip

- **Hüseyin Emre Kurban:** okuyucu çekirdeği, OCR, yapay zekâ ve wiki
- **İrem Şura Erkan:** dağıtım, CI/CD, Türkçe ve İngilizce arayüz, rapor ve sunum
- **Melih Kırcalı:** notlar, raflar ve uygulama içi rehber
