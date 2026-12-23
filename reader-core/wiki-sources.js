const NON_SERIES_PREFIX = /^(?:chapter|bölüm|part|section|unit|lesson|lecture|appendix|ek|week|day|year|edition|baskı)\b/iu;

function cleanSeriesName(raw) {
    return String(raw || '').replace(/[,:;\s–—-]+$/u, '').trim();
}

// A volume is explicit. Numbers in a textbook title, dates and chapter numbers are not volumes.
// Recognizes trailing markers ("Example, Vol. 28", "Example 28. Cilt", "Mistborn Book 3")
// as well as titled volume formats ("Harry Potter 1 - Harry Potter and the Sorcerer's Stone",
// "Dune, Vol. 2: Dune Messiah").
export function seriesInfo(title) {
    const text = String(title || '').replace(/\.(?:pdf|epub|htmlz?|zip)$/iu, '').trim();
    if (!text) return null;

    // 1. Explicit volume keyword (Vol./Volume/Book/Cilt/Kitap/#), optionally followed by a subtitle after : or - or —
    const explicit = text.match(
        /^(.+?)[\s,:–—_-]+(?:(?:vol(?:ume)?\.?|book|cilt|kitap|#)\s*(\d{1,3})|(\d{1,3})\.?\s*(?:cilt|kitap))(?:\s*(?:\(([^()]*)\)|[:–—-]\s*.+))?$/iu
    );
    if (explicit) {
        const series = cleanSeriesName(explicit[1]);
        const volume = Number(explicit[2] || explicit[3]);
        if (series.length >= 2 && !NON_SERIES_PREFIX.test(series) && volume >= 1 && volume <= 999) {
            return { series, volume, edition: (explicit[4] || '').trim() };
        }
    }

    // 2. Numbered series with explicit separator + subtitle: "Harry Potter 1 - Sorcerer's Stone"
    const titled = text.match(/^([\p{L}][\p{L}\s'’.-]{1,60}?)\s+(\d{1,2})\s*(?:[-–—:]\s+.+)$/u);
    if (titled) {
        const series = cleanSeriesName(titled[1]);
        const volume = Number(titled[2]);
        if (series.length >= 3 && !NON_SERIES_PREFIX.test(series) && volume >= 1 && volume <= 99) {
            return { series, volume, edition: '' };
        }
    }

    return null;
}

const normSeriesKey = value => String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

// Group books into ordered series using explicit LLM/book metadata first, then title parsing,
// plus safe prefix matching for unnumbered sequels/spin-offs (e.g. "Harry Potter and the Cursed Child")
// when at least 2 numbered books share that exact series prefix.
export function groupLibrarySeries(books = [], llmSeries = []) {
    const byId = new Map(books.map(b => [b.id, b]));
    const assigned = new Map(); // bookId -> { name, order }

    // 1. Explicit LLM / saved series groupings (highest priority)
    for (const group of Array.isArray(llmSeries) ? llmSeries : []) {
        const name = cleanSeriesName(group?.name || group?.title);
        if (!name || !Array.isArray(group.books)) continue;
        const validMembers = [];
        for (const item of group.books) {
            const bookId = typeof item === 'string' ? item : (item?.bookId || item?.id);
            if (!bookId || !byId.has(bookId) || assigned.has(bookId)) continue;
            const order = Number(item?.order ?? item?.volume);
            validMembers.push({ bookId, order: Number.isFinite(order) && order > 0 ? order : null });
        }
        if (validMembers.length >= 2) {
            validMembers.forEach((m, idx) => assigned.set(m.bookId, { name, order: m.order ?? (idx + 1) }));
        }
    }

    // 2. Title-parsed seriesInfo for unassigned books
    const buckets = new Map(); // key -> { name, members: [{ book, order }] }
    for (const book of books) {
        if (!book?.id) continue;
        if (assigned.has(book.id)) {
            const meta = assigned.get(book.id);
            const key = normSeriesKey(meta.name);
            if (!buckets.has(key)) buckets.set(key, { name: meta.name, members: [] });
            buckets.get(key).members.push({ book, order: meta.order });
            continue;
        }
        const info = seriesInfo(book.title);
        if (!info) continue;
        const key = normSeriesKey(info.series);
        if (!key) continue;
        if (!buckets.has(key)) buckets.set(key, { name: info.series, members: [] });
        buckets.get(key).members.push({ book, order: info.volume });
    }

    // 3. Unnumbered sequel/companion matching against established 2+ book series prefixes
    const established = [...buckets.entries()]
        .filter(([, b]) => b.members.length >= 2 && b.name.length >= 4)
        .sort((a, b) => b[0].length - a[0].length);
    const inBucket = new Set([...buckets.values()].flatMap(b => b.members.map(m => m.book.id)));
    for (const book of books) {
        if (!book?.id || inBucket.has(book.id)) continue;
        const titleKey = normSeriesKey(book.title);
        for (const [key, bucket] of established) {
            if (titleKey === key || titleKey.startsWith(key + ' ')) {
                const maxOrder = bucket.members.reduce((m, x) => Math.max(m, x.order || 0), 0);
                bucket.members.push({ book, order: maxOrder + 1 });
                inBucket.add(book.id);
                break;
            }
        }
    }

    const series = [];
    for (const bucket of buckets.values()) {
        if (bucket.members.length < 2) continue;
        bucket.members.sort((a, b) => (a.order ?? 99999) - (b.order ?? 99999) || a.book.title.localeCompare(b.book.title));
        series.push({
            name: bucket.name,
            key: normSeriesKey(bucket.name),
            books: bucket.members.map((m, idx) => ({
                bookId: m.book.id,
                title: m.book.title,
                order: m.order ?? (idx + 1),
                book: m.book
            }))
        });
    }
    series.sort((a, b) => b.books.length - a.books.length || a.name.localeCompare(b.name));
    return series;
}

// Shared by map bridges and topic indexing. A bare section label says
// nothing about the subject, while e.g. "Introduction to Algorithms" does.
const structuralHeadings = new Set([
    'giriş', 'giris', 'sonuç', 'sonuc', 'özet', 'ozet', 'önsöz', 'onsoz',
    'künye', 'kunye', 'kaynakça', 'kaynakca', 'not', 'notlar', 'bölüm', 'bolum',
    'introduction', 'conclusion', 'summary', 'preface', 'notes', 'chapter'
]);

export function isStructuralHeading(title) {
    const words = String(title || '').normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
        .replace(/^(?:(?:bölüm|bolum|chapter)\s+)?\d+(?:\s+\d+)*\s+/iu, '')
        .replace(/\s+\d+$/u, '');
    return structuralHeadings.has(words.toLocaleLowerCase('tr')) || structuralHeadings.has(words.toLowerCase());
}
