'use strict';
// The browser extension (extension/): the article it finds on a news page and its reading with the reader's own speech
// player (reader-tts.js, copied by extension/build.mjs). The player runs in the page here, as the extension's content
// script imports it; the browser's speech service is the reader tests' driver.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { installReaderSpeechDriver } = require('./helpers/reader-page.cjs');

const root = path.resolve(__dirname, '..');
const extension = path.join(root, 'extension');
const requireLocal = createRequire(path.join(root, 'local/package.json'));

// What a reader of the page hears, in order: no menu, breadcrumb, sharing bar, photo credit, text for screen readers
// only, ad, related stories, most-read box, newsletter box, tags, article footer, comments, sidebar, site footer or
// cookie banner.
const ARTICLE = [
    'Kıyı kentinde yeni kütüphane açıldı',
    'Belediyenin üç yıldır süren projesi, kentin en eski deposunu herkese açık bir okuma salonuna çevirdi.',
    'Yazan: Ayşe Demir · 29 Ekim 2026',
    'Kütüphanenin okuma salonu, açılış günü.',
    'Kentin liman bölgesindeki eski tütün deposu, üç yıl süren onarımın ardından dün kapılarını okurlara açtı. Belediye, yapının taş duvarlarını, ahşap tavanını ve demir pencerelerini koruyarak içine yüz yirmi bin kitaplık bir koleksiyon yerleştirdi. Açılışa katılan yüzlerce kişi, sabahın erken saatlerinden itibaren deponun önünde uzun bir kuyruk oluşturdu.',
    'Proje, kentteki okuma alışkanlığını artırmak amacıyla 2023 yılında başlatıldı. Mimarlar, yapının tarihi dokusunu değiştirmemek için yeni bölümleri hafif çelik iskeletlerle kurdu, eski duvarlara tek bir çivi bile çakılmadı. Restorasyon ekibinden Mehmet Kaya, en zor işin çatıyı taşıyan kirişlerin tek tek sökülüp yeniden yerleştirilmesi olduğunu söyledi.',
    'Kütüphane hafta içi sabah sekizden gece yarısına kadar, hafta sonları ise öğleden sonra dörde kadar açık kalacak. Üyelik ücretsiz olacak, okurlar kimlik kartlarıyla kayıt yaptırarak aynı gün kitap ödünç alabilecek. Salonların tamamında kablosuz internet, çalışma masaları ve sessiz okuma odaları bulunuyor.',
    'Gençler için ayrı bir kat',
    'Binanın en üst katı, on üç ile on sekiz yaş arasındaki gençlere ayrıldı. Burada çizgi romanlar, bilim kurgu dizileri, sınavlara hazırlık kaynakları ve küçük bir ses kayıt stüdyosu yer alıyor. Kat sorumlusu Elif Şahin, gençlerin kendi okuma kulüplerini kurabilmesi için toplantı odalarının akşamları ücretsiz kullanılabileceğini belirtti.',
    '“Burası yalnızca kitapların durduğu bir yer değil, kentin yeniden buluştuğu bir meydan olacak,” dedi Belediye Başkanı Zeynep Arslan.',
    'Açılış haftası boyunca her akşam yazarlarla söyleşiler, çocuklar için masal saatleri ve eski kent fotoğraflarından oluşan bir sergi düzenlenecek. Program ayrıntıları kütüphanenin girişindeki duyuru panosunda ve belediyenin internet sitesinde yayımlandı.',
    'Belediye, önümüzdeki yıl ilçelerde de benzer okuma salonları açmayı planlıyor. Bunun için kullanılmayan iki okul binası ve bir eski sinema salonu şimdiden belirlendi, projelerin çizimlerine başlandı.'
];
const COMMENT = 'Çok güzel bir haber, tebrikler. Ben de geçen hafta gittim, salonlar gerçekten ferah, kitaplar düzenli, görevliler yardımsever, kafeterya da makul fiyatlı. Ancak otopark sorunu var, akşam saatlerinde yer bulmak neredeyse imkansız, belediyenin buna da bir çözüm bulması gerekiyor.';
const [title, standfirst, byline, caption, ...body] = ARTICLE;
const NEWS = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>${title} - Örnek Haber</title>
<meta property="og:title" content="${title}"><link rel="stylesheet" href="/extension/highlight.css">
<style>body { margin: 0; font: 18px/1.6 Georgia, serif; } main { max-width: 680px; margin: 0 auto; padding: 0 16px; }
.site-header { position: sticky; top: 0; height: 56px; background: #fff; border-bottom: 1px solid #ccc; }
.site-header li { display: inline; margin-right: 12px; } .photo { display: block; width: 100%; height: 300px; background: #ddd; }
.cookie-banner { position: fixed; left: 0; right: 0; bottom: 0; background: #eee; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.photo-wrap { position: relative; } .photo-label { position: absolute; right: 4px; bottom: 4px; }</style></head><body>
<header class="site-header"><h1 class="visually-hidden">Örnek Haber</h1><a href="/">Örnek Haber</a><nav><ul><li><a href="/gundem">Gündem</a></li><li><a href="/spor">Spor</a></li><li><a href="/ekonomi">Ekonomi</a></li></ul></nav></header>
<div class="breadcrumb"><a href="/">Ana sayfa</a> › <a href="/kultur">Kültür</a></div>
<main><article>
<header class="article-header"><p class="kicker"><a href="/kultur">Kültür</a></p><h1>${title}</h1><p class="standfirst">${standfirst}</p>
<div class="byline">Yazan: <a href="/yazar/ayse">Ayşe Demir</a> · 29 Ekim 2026</div>
<div class="share-bar"><button>Paylaş</button> <a href="#">Facebook</a> <a href="#">X</a></div></header>
<figure><div class="photo-wrap"><img class="photo" alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><div class="photo-label">Anadolu Ajansı</div></div>
<figcaption><span class="visually-hidden">Fotoğraf altyazısı, </span>${caption}</figcaption></figure><p class="photo-credit">Fotoğraf: Örnek Haber arşivi</p>
<div class="article-body"><p>${body[0]}</p><p>${body[1]}</p><div class="ad-slot"><p>Reklam</p></div><p>${body[2]}</p>
<h2>${body[3]}</h2><p>${body[4]}</p><blockquote><p>${body[5]}</p></blockquote>
<aside class="related"><h3>İlgili haberler</h3><ul><li><a href="#">Liman yolunda yeni düzenleme</a></li><li><a href="#">Sahil parkına bisiklet yolu</a></li></ul></aside>
<section class="box-most"><div class="box-title">En çok okunanlar</div><ol><li><a href="#">Liman yolunda yeni trafik düzenlemesi</a></li><li><a href="#">Sahil parkına bisiklet yolu yapılacak</a></li></ol></section>
<p>${body[6]}</p><div class="newsletter-box"><p>Haber bültenimize abone olun, günün öne çıkan haberleri her sabah e-postanıza gelsin.</p></div>
<p>${body[7]}</p><ul class="tags"><li><a href="#">kütüphane</a></li><li><a href="#">belediye</a></li></ul></div>
<footer class="article-footer"><p>Bu haber 29 Ekim 2026 tarihinde güncellendi.</p></footer></article>
<section id="comments" class="comments"><h2>Yorumlar (2)</h2><div class="comment"><p>${COMMENT}</p></div>
<div class="comment"><p>Keşke diğer kentlerde de böyle projeler olsa, bizim ilçede kütüphane, sinema, tiyatro, sergi salonu, hiçbiri yok, gençler vaktini kahvelerde geçiriyor, aileler çocuklarını götürecek bir yer bulamıyor.</p></div></section>
<div class="most-read"><h2>En çok okunanlar</h2><ol><li><a href="#">Liman yolunda yeni düzenleme</a></li><li><a href="#">Sahil parkına bisiklet yolu</a></li></ol></div></main>
<aside class="sidebar"><p>Hava durumu: bugün parçalı bulutlu, en yüksek sıcaklık yirmi iki derece, akşam saatlerinde rüzgar kuvvetlenecek.</p></aside>
<footer class="site-footer"><p>© 2026 Örnek Haber. Tüm hakları saklıdır.</p></footer>
<div class="cookie-banner" role="dialog"><p>Bu sitede çerezler kullanılmaktadır, devam ederek kabul etmiş olursunuz.</p><button>Tamam</button></div>
</body></html>`;

// A one-page PDF whose text items lie over one another: a 90-point word across a 14-point line under it.
function overlappingPdf() {
    const stream = 'BT /F1 90 Tf 60 520 Td (WWWWWWWW) Tj ET BT /F1 14 Tf 72 560 Td (The title line reads on under the logo word) Tj ET' +
        ' BT /F1 14 Tf 72 400 Td (A paragraph further down the page.) Tj ET';
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((object, k) => { const at = pdf.length; pdf += `${k + 1} 0 obj\n${object}\nendobj\n`; return at; });
    const xref = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('') +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    return Buffer.from(pdf, 'latin1');
}

let browser, server, base;
before(async () => {
    const { buildExtension } = await import(pathToFileURL(path.join(extension, 'build.mjs')).href);
    buildExtension();
    server = http.createServer((request, response) => {
        const { pathname } = new URL(request.url, 'http://localhost');
        // A PDF in the browser's viewer: the page is only the viewer's frame; the file itself is fetched again.
        // An OCR'd page's text layer: a wide logo word drawn over the title line, as a cover's garbled logo is.
        if (pathname === '/cover.pdf') {
            if (request.headers['sec-fetch-dest'] === 'document') return response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body></body>');
            return response.writeHead(200, { 'content-type': 'application/pdf' }).end(overlappingPdf());
        }
        if (pathname === '/slides.pdf') {
            if (request.headers['sec-fetch-dest'] === 'document') response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body><embed type="application/pdf"></body>');
            else response.writeHead(200, { 'content-type': 'application/pdf' }).end(fs.readFileSync(path.join(root, 'tests/fixtures/typography-outline.pdf')));
            return;
        }
        if (pathname === '/news.html') {
            response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(NEWS);
            return;
        }
        const file = path.join(extension, path.normalize(pathname.replace(/^\/extension\//u, '/')));
        if (!pathname.startsWith('/extension/') || !file.startsWith(extension + path.sep)) {
            response.writeHead(404).end();
            return;
        }
        fs.readFile(file, (error, data) => {
            if (error) response.writeHead(404).end();
            else response.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : /\.m?js$/u.test(file) ? 'text/javascript' : 'application/octet-stream' }).end(data);
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
    const { default: puppeteer } = await import(pathToFileURL(requireLocal.resolve('puppeteer')).href);
    browser = await puppeteer.launch({ executablePath: process.env.READER_TEST_BROWSER_EXECUTABLE || undefined, headless: true });
});
after(async () => {
    await browser?.close();
    server?.close();
});

// The news page with the extension's player, its choices kept in `window.kept` (the extension's storage).
async function openNews(t) {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setViewport({ width: 900, height: 700 });
    await page.evaluateOnNewDocument(installReaderSpeechDriver);
    await page.goto(`${base}/news.html`, { waitUntil: 'load' });
    await page.evaluate(async () => {
        const { createPlayer } = await import('/extension/player.js');
        window.kept = new Map();
        window.run = createPlayer({ storage: { getItem: key => window.kept.get(key) ?? null, setItem: (key, value) => window.kept.set(key, value) } });
    });
    return page;
}

// The utterance just given to the voice, the word highlighted (and whether it is on screen, uncovered) and the panel.
function reading() {
    const panel = document.querySelector('reader-speech')?.shadowRoot;
    const range = [...CSS.highlights.get('reader-tts-word') || []][0];
    const rect = range?.getBoundingClientRect();
    const hit = rect && document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const record = window.readerSpeechDriver.records.at(-1);
    return { count: window.readerSpeechDriver.records.length, text: record?.utterance.text, rate: record?.utterance.rate,
        word: range?.toString() ?? null, shown: !!hit && range.startContainer.parentElement.contains(hit),
        state: panel?.querySelector('.play').dataset.state ?? null, paused: window.readerSpeechDriver.paused };
}

async function utterance(page, count) {
    await page.waitForFunction(count => window.readerSpeechDriver.records.length === count, {}, count);
    return page.evaluate(reading);
}

test('extension: the article is its headline and body, without menus, ads, sharing, other stories or comments', async t => {
    const page = await openNews(t);
    const blocks = await page.evaluate(async () => {
        const { findArticle } = await import('/extension/article.js');
        return findArticle(document).blocks.map(block => block.textContent.replace(/\s+/gu, ' ').trim());
    });
    // (The caption's text for screen readers is in its block, but never read: see the next test.)
    assert.deepEqual(blocks, ARTICLE.map(text => text === caption ? `Fotoğraf altyazısı, ${text}` : text));
});

test('extension: the article is read block by block with the reader\'s highlight, kept on screen, and the page is left as it was', async t => {
    const page = await openNews(t);
    const original = await page.evaluate(() => document.body.outerHTML);
    await page.evaluate(() => { window.run('toggle'); });
    // Reading starts at the first word on screen: the headline.
    assert.equal((await utterance(page, 1)).text, title);
    await page.evaluate(() => window.readerSpeechDriver.emit('boundary', 5));
    const marked = await page.evaluate(reading);
    assert.equal(marked.word, 'kentinde');
    assert.equal(marked.state, 'playing');
    // The reader's dashed box around the block read, 2 px off it.
    const box = await page.evaluate(() => {
        const outline = document.querySelector('reader-speech').shadowRoot.querySelector('.box').getBoundingClientRect();
        const block = document.querySelector('article h1').getBoundingClientRect();
        return [outline.left - block.left, outline.top - block.top, outline.right - block.right, outline.bottom - block.bottom];
    });
    assert.deepEqual(box.map(Math.round), [-3, -3, 3, 3]);
    for (let index = 1; index < ARTICLE.length; index++) {
        await page.evaluate(() => window.readerSpeechDriver.emit('end'));
        const now = await utterance(page, index + 1);
        assert.equal(now.text, ARTICLE[index]);
        assert.ok(now.shown, `the first word of “${ARTICLE[index].slice(0, 30)}” is on screen`);
    }
    await page.evaluate(() => window.readerSpeechDriver.emit('end'));
    await page.waitForFunction(() => document.querySelector('reader-speech').shadowRoot.querySelector('.play').dataset.state === 'idle', { timeout: 25000 });
    assert.equal(await page.evaluate(() => CSS.highlights.has('reader-tts-word')), false);
    assert.equal(await page.evaluate(() => document.body.outerHTML), original);
});

test('extension: reading starts at the selection, pauses, steps by paragraph, jumps to a clicked word and keeps its speed', async t => {
    const page = await openNews(t);
    const third = ARTICLE.indexOf(body[2]);
    await page.evaluate(word => {
        const node = [...document.querySelectorAll('.article-body > p')][2].firstChild;
        const range = document.createRange();
        range.setStart(node, node.data.indexOf(word));
        range.setEnd(node, node.data.indexOf(word) + word.length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        window.run('start');
    }, 'Üyelik');
    assert.equal((await utterance(page, 1)).text, body[2].slice(body[2].indexOf('Üyelik')));

    await page.evaluate(() => window.run('toggle'));
    assert.deepEqual(await page.evaluate(reading).then(({ state, paused }) => ({ state, paused })), { state: 'paused', paused: true });
    await page.evaluate(() => window.run('toggle'));
    assert.deepEqual(await page.evaluate(reading).then(({ state, paused }) => ({ state, paused })), { state: 'playing', paused: false });

    const panel = selector => page.evaluate(selector => document.querySelector('reader-speech').shadowRoot.querySelector(selector).click(), selector);
    await panel('.next');
    assert.equal((await utterance(page, 2)).text, ARTICLE[third + 1]);
    await panel('.prev');
    assert.equal((await utterance(page, 3)).text, ARTICLE[third]);

    // The speed chosen applies at once and is kept in the extension's storage, not the site's.
    await page.evaluate(() => {
        const speed = document.querySelector('reader-speech').shadowRoot.querySelector('.speed');
        speed.value = '1.5';
        speed.dispatchEvent(new Event('change'));
    });
    assert.equal((await utterance(page, 4)).rate, 1.5);
    assert.deepEqual(await page.evaluate(() => [window.kept.get('ttsSpeed'), localStorage.length]), ['1.5', 0]);

    // A click on a word of the article reads on from it.
    const point = await page.evaluate(word => {
        const node = [...document.querySelectorAll('.article-body > p')][4].firstChild;
        node.parentElement.scrollIntoView({ block: 'center' });
        const range = document.createRange();
        range.setStart(node, node.data.indexOf(word));
        range.setEnd(node, node.data.indexOf(word) + word.length);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }, 'Program');
    await page.mouse.click(point.x, point.y);
    assert.equal((await utterance(page, 5)).text, body[6].slice(body[6].indexOf('Program')));

    await panel('.close');
    assert.deepEqual(await page.evaluate(() => [document.querySelector('reader-speech'), CSS.highlights.has('reader-tts-word')]), [null, false]);
});

test('extension: text the page adds while it is read (an answer still being written) is read on', async t => {
    const page = await openNews(t);
    await page.evaluate(() => { window.run('toggle'); });
    await utterance(page, 1);
    for (let index = 1; index < ARTICLE.length; index++) {
        await page.evaluate(() => window.readerSpeechDriver.emit('end'));
        await utterance(page, index + 1);
    }
    // The paragraph read grows: its new words are read after it, not skipped.
    await page.evaluate(() => document.querySelector('.article-body > p:last-of-type').append(' Yeni salonlar iki yıl içinde açılacak.'));
    await page.evaluate(() => window.readerSpeechDriver.emit('end'));
    assert.equal((await utterance(page, ARTICLE.length + 1)).text, 'Yeni salonlar iki yıl içinde açılacak.');
    // At the end, reading waits for what comes next: a new paragraph, added once the voice had finished.
    await page.evaluate(() => window.readerSpeechDriver.emit('end'));
    await new Promise(resolve => setTimeout(resolve, 1000));
    const added = 'Belediye sözcüsü, ilk salonun gelecek bahar açılacağını, kayıtların ise kış aylarında başlayacağını, ayrıca çocuklar için yaz okulu düzenleneceğini açıkladı.';
    await page.evaluate(text => {
        const paragraph = document.createElement('p');
        paragraph.textContent = text;
        document.querySelector('.article-body').append(paragraph);
    }, added);
    assert.equal((await utterance(page, ARTICLE.length + 2)).text, added);
    assert.equal(await page.evaluate(() => document.querySelector('reader-speech').shadowRoot.querySelector('.play').dataset.state), 'playing');
});

test('extension: a PDF in the browser\'s viewer is read from its own text, page by page', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.evaluateOnNewDocument(installReaderSpeechDriver);
    await page.evaluateOnNewDocument(() => Object.defineProperty(Document.prototype, 'contentType', { get: () => 'application/pdf' }));
    await page.goto(`${base}/slides.pdf`, { waitUntil: 'load' });
    // As content.js: the PDF's text first, then the player.
    await page.evaluate(async () => {
        await (await import('/extension/pdf-page.js')).showPdf(document);
        const { createPlayer } = await import('/extension/player.js');
        window.run = createPlayer();
        window.run('toggle');
    });
    // Every block of every page, links (a contents page) as well.
    const read = [(await utterance(page, 1)).text];
    for (let count = 2; count <= 5; count++) {
        await page.evaluate(() => window.readerSpeechDriver.emit('end'));
        read.push((await utterance(page, count)).text);
    }
    assert.deepEqual(read, ['Native typography document, page 1.', 'First linked chapter', 'Second linked chapter',
        'Project website', 'Native typography document, page 2.']);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.reader-pdf-page').length), 4);
    // The menu item on a selection in the viewer, while reading: its text (with the viewer's line break) is found.
    await page.evaluate(() => window.run({ command: 'start', text: 'He whispered remember\nme, then fell silent.' }));
    assert.equal((await utterance(page, 6)).text, 'He whispered remember me, then fell silent.');
});

test('extension: a PDF\'s words under another word of its see-through text layer are on screen: the page stays put', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setViewport({ width: 900, height: 700 });
    await page.evaluateOnNewDocument(installReaderSpeechDriver);
    await page.evaluateOnNewDocument(() => Object.defineProperty(Document.prototype, 'contentType', { get: () => 'application/pdf' }));
    await page.goto(`${base}/cover.pdf`, { waitUntil: 'load' });
    await page.evaluate(async () => {
        await (await import('/extension/pdf-page.js')).showPdf(document);
        const { createPlayer } = await import('/extension/player.js');
        window.run = createPlayer();
    });
    // The title line's words, one under the logo word: read from there, word by word.
    const start = await page.evaluate(() => {
        const span = [...document.querySelectorAll('.textLayer span')].find(node => node.textContent.startsWith('The title'));
        const range = document.createRange();
        range.setStart(span.firstChild, 0);
        range.setEnd(span.firstChild, 3);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        window.run('start');
        return scrollY;
    });
    const spoken = await utterance(page, 1);
    assert.match(spoken.text, /^The title line/);
    const tops = [];
    for (const match of spoken.text.matchAll(/\S+/g)) {
        await page.evaluate(at => window.readerSpeechDriver.emit('boundary', at), match.index);
        tops.push(await page.evaluate(() => scrollY));
    }
    // (Each word was taken for hidden under the logo word, the page scrolled to a third, then the middle, and back.)
    assert.deepEqual(tops, tops.map(() => start));
});

test('extension: a selection outside the article reads the box it is in', async t => {
    const page = await openNews(t);
    await page.evaluate(word => {
        const node = document.querySelector('.comment p').firstChild;
        const range = document.createRange();
        range.setStart(node, node.data.indexOf(word));
        range.setEnd(node, node.data.indexOf(word) + word.length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        window.run('toggle');
    }, 'otopark');
    assert.equal((await utterance(page, 1)).text, COMMENT.slice(COMMENT.indexOf('otopark')));
    await page.evaluate(() => window.readerSpeechDriver.emit('end'));
    await page.waitForFunction(() => document.querySelector('reader-speech').shadowRoot.querySelector('.play').dataset.state === 'idle', { timeout: 25000 });
    assert.equal((await page.evaluate(reading)).count, 1);
});

test('extension: a site dialog over the whole page does not keep reading from starting', async t => {
    const page = await openNews(t);
    await page.evaluate(() => {
        document.querySelector('.cookie-banner').style.top = '0';
        window.run('toggle');
    });
    assert.equal((await utterance(page, 1)).text, title);
});

test('extension: a start in text the voice does not read (for screen readers only) reads on from the next word read', async t => {
    const page = await openNews(t);
    await page.evaluate(() => {
        const node = document.querySelector('figcaption .visually-hidden').firstChild;
        const range = document.createRange();
        range.setStart(node, 0);
        range.setEnd(node, 8);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        window.run('start');
    });
    assert.equal((await utterance(page, 1)).text, caption);
});

test('extension: when a Reader server is connected, the toolbar offers the TTS API and switches between engines', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setViewport({ width: 900, height: 700 });
    await page.evaluateOnNewDocument(installReaderSpeechDriver);
    await page.goto(`${base}/news.html`, { waitUntil: 'load' });
    await page.evaluate(async () => {
        const { createPlayer } = await import('/extension/player.js');
        window.kept = new Map();
        window.cloudSpoken = [];
        const cloudVoices = async () => [
            { name: 'en-US-AndrewMultilingualNeural', locale: 'en-US' },
            { name: 'tr-TR-EmelNeural', locale: 'tr-TR' },
            { name: 'en-US-JennyNeural', locale: 'en-US' }
        ];
        const cloud = {
            paused: false,
            speak: utterance => {
                window.cloudSpoken.push(utterance);
                setTimeout(() => utterance.onstart?.(), 10);
                setTimeout(() => utterance.onboundary?.({ charIndex: 0 }), 20);
            },
            prepare: () => {},
            cancel: () => {},
            pause: () => {},
            resume: () => {}
        };
        window.run = createPlayer({
            cloud,
            cloudVoices,
            storage: { getItem: key => window.kept.get(key) ?? null, setItem: (key, value) => window.kept.set(key, value) }
        });
    });

    // Start reading: engine selector is visible and defaults to TTS API
    await page.evaluate(() => window.run('start'));
    await page.waitForFunction(() => {
        const engine = document.querySelector('reader-speech')?.shadowRoot?.querySelector('.engine');
        return engine && !engine.hidden;
    });

    const info = await page.evaluate(() => {
        const root = document.querySelector('reader-speech').shadowRoot;
        const engine = root.querySelector('.engine');
        return {
            engineHidden: engine.hidden,
            engineValue: engine.value,
            options: Array.from(engine.options).map(o => o.value),
            voiceValue: root.querySelector('.voice').value,
            voiceOptions: Array.from(root.querySelector('.voice').options).map(o => ({ value: o.value, text: o.textContent, parent: o.parentElement.label }))
        };
    });
    assert.equal(info.engineHidden, false);
    assert.equal(info.engineValue, 'api');
    assert.deepEqual(info.options, ['api', 'browser']);

    // Short introductory blocks share one request. The article must still start at its title.
    await page.waitForFunction(() => window.cloudSpoken.length === 1);
    const spoken = await page.evaluate(() => ({
        text: window.cloudSpoken[0].text,
        voice: window.cloudSpoken[0].voice?.name
    }));
    assert.equal(spoken.text, `${title}. ${standfirst} ${byline}. ${caption}`);
    assert.equal(spoken.voice, 'tr-TR-EmelNeural');
    await page.waitForFunction(() => CSS.highlights.get('reader-tts-word')?.size);
    const second = await page.evaluate(at => {
        window.cloudSpoken[0].onboundary({ charIndex: at });
        const [range] = CSS.highlights.get('reader-tts-word');
        return range.startContainer.parentElement.closest('.standfirst')?.textContent;
    }, spoken.text.indexOf(standfirst));
    assert.equal(second, standfirst);

    await page.evaluate(() => {
        const voice = document.querySelector('reader-speech').shadowRoot.querySelector('.voice');
        voice.value = 'api:en-US-AndrewMultilingualNeural';
        voice.dispatchEvent(new Event('change'));
    });
    assert.equal(await page.evaluate(() => window.kept.get('ttsVoice:api:tr')), 'api:en-US-AndrewMultilingualNeural');
    assert.equal(await page.evaluate(() => window.cloudSpoken.at(-1).voice.name), 'en-US-AndrewMultilingualNeural');

    // Switch to browser engine: engine change is saved in storage
    await page.evaluate(() => {
        const engine = document.querySelector('reader-speech').shadowRoot.querySelector('.engine');
        engine.value = 'browser';
        engine.dispatchEvent(new Event('change'));
    });
    assert.equal(await page.evaluate(() => window.kept.get('ttsEngine')), 'browser');
});
