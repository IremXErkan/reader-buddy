'use strict';
// One wiki for all volumes of a series, drawn together from the wiki and the pages each volume has of its own.
// Nothing of it is stored: how much a reader may see changes with every volume they finish.

const { groupLibrarySeries } = require('../../../../../reader-core/wiki-sources.js');
const { seriesProgress, earliestWikiPos, joinPages } = require('../../../../../reader-core/wiki-filter.js');
const { createWikiModel } = require('../../../models/wiki.model');
const { createWikiPageModel, subjectKey, entryTitles } = require('../../../models/wiki-page.model');
const { httpError } = require('../../../utils/http-error');
const { t } = require('../../../utils/locale');
const { visibleBook } = require('../books.service');
const { normalizeLanguage } = require('./prompts');
const { subjectsOf } = require('./page-writer.service');

const SERIES_ID = 'series:';
const isSeriesId = id => typeof id === 'string' && id.startsWith(SERIES_ID);
const LINK = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu;

/** The page of the entry `own` with every subject called by the title its entry has in the series. */
function withTitles(page, titleOf, own) {
    const inText = entry => ({
        ...entry, text: entry.text.replace(LINK, (whole, title, words) => {
            const to = titleOf(title);
            return to === own ? words || title : to === title ? whole : `[[${to}|${words || title}]]`;
        })
    });
    return {
        ...page,
        lead: page.lead.map(inText),
        card: page.card.map(row => ({ ...row, value: inText({ text: row.value }).text })),
        links: page.links.map(link => ({ ...link, to: titleOf(link.to) })).filter(({ to }) => to !== own),
        sections: page.sections.map(section => ({ ...section, paragraphs: section.paragraphs.map(inText) }))
    };
}

function createSeriesWikis({ db, books }) {
    const wikis = createWikiModel(db);
    const pageModel = createWikiPageModel(db);

    const shelfOf = uid => books.forUser(uid).filter(book => visibleBook(book, uid));
    const single = ({ modular, booksJson, fromAtlas }) => modular && !fromAtlas && (!booksJson || JSON.parse(booksJson).length < 2);

    /** The wiki of one volume: the one its reading wrote, else its newest. */
    function wikiRow(rows, bookId) {
        const own = rows.filter(row => row.bookId === bookId && single(row));
        return own.find(({ id }) => id === 'unified:' + bookId) || own[0] || null;
    }

    /** The series of the shelf in which at least two volumes have a wiki: { name, volumes: [{ book, volume, row }] }.
     *  Of two editions of a volume the one with a wiki stands for it. */
    function seriesOf(uid) {
        const rows = wikis.listVersions(uid);
        return groupLibrarySeries(shelfOf(uid)).flatMap(({ name, books: members }) => {
            const volumes = new Map();
            for (const { book, order } of members) {
                const row = wikiRow(rows, book.id);
                if (!volumes.has(order) || (!volumes.get(order).row && row)) volumes.set(order, { book, volume: order, row });
            }
            return [...volumes.values()].filter(({ row }) => row).length < 2 ? [] : [{ name, volumes: [...volumes.values()] }];
        });
    }

    const seriesWith = (uid, bookId) => seriesOf(uid).find(({ volumes }) => volumes.some(({ book }) => book.id === bookId)) || null;

    /** The entries of `volumes` in one wiki: a subject joins the entry that bears its title or that its page goes on from.
     *  Each volume adds one layer to an entry, also where two of its subjects are the same. */
    function join(uid, volumes) {
        const told = volumes.filter(({ row }) => row).map(({ book, volume, row }) => {
            const { groups, language } = JSON.parse(wikis.get(uid, book.id, row.id).data), tongue = normalizeLanguage(language);
            const pages = new Map([...pageModel.pages(uid, book.id)].filter(([, page]) => page.language === tongue));
            return { bookId: book.id, volume, subjects: subjectsOf(groups), pages, pictures: pageModel.pictures(uid, book.id) };
        });
        const entryOf = entryTitles(told.map(({ pages }) => pages)), entries = new Map();
        for (const { bookId, volume, subjects, pages, pictures } of told) {
            const own = new Map();
            for (const subject of subjects) {
                const { key, title, category, character } = subject, at = entryOf(title);
                const entry = entries.get(at) || { title, group: '', category, character: null, aliases: new Set(), layers: [] };
                entries.set(at, entry);
                if (key === at && subjectKey(entry.title) !== at) entry.title = title;
                entry.group ||= pages.get(key)?.group || '';
                if (character && (!entry.character || entry.character === 'other')) entry.character = character;
                entry.aliases.add(title);
                own.set(entry, [...(own.get(entry) || []), subject]);
            }
            const titleOf = title => entries.get(entryOf(title))?.title || title;
            for (const [entry, same] of own) {
                const written = same.flatMap(({ key }) => pages.get(key) || []), page = written.length ? joinPages(written) : null;
                const drawn = same.find(({ key }) => pictures.has(key));
                entry.layers.push({
                    bookId, volume, titles: same.map(({ title }) => title), title: drawn?.title || page?.title || same[0].title, page: page && withTitles(page, titleOf, entry.title),
                    notes: same.flatMap(({ paragraphs }) => paragraphs), ...(drawn ? { picture: pictures.get(drawn.key) } : {})
                });
            }
        }
        return [...entries.values()];
    }

    /** What the volumes before `bookId` have said, as entries with all their titles and the newest page of each:
     *  [{ title, titles, group, character, page }]. */
    function earlier(uid, bookId) {
        const { volumes } = seriesWith(uid, bookId) || { volumes: [] };
        return join(uid, volumes.slice(0, Math.max(0, volumes.findIndex(({ book }) => book.id === bookId)))).map(({ title, aliases, group, character, layers }) => ({
            title, titles: [...aliases], group, character, page: layers.findLast(({ page }) => page)?.page || null
        }));
    }

    /** How many volumes of a series its wiki shows: up to the one the reader is in, with `all` every one. */
    const openCount = (volumes, all) => (all ? volumes.length : seriesProgress(volumes.map(({ book }) => book)).index + 1);

    /** The place of a source or a note in its volume. */
    const placed = (pos, { book, volume }) => pos && { ...pos, volume, bookId: book.id };

    /** The wiki of the series with everything up to the volume the reader is in; with `all` to its end. Volumes behind
     *  that place are named, but nothing of what they tell leaves the server. */
    function record(uid, id, { all = false } = {}) {
        const series = isSeriesId(id) && seriesWith(uid, id.slice(SERIES_ID.length));
        if (!series) throw httpError(404, t('server.noSeriesWiki'));
        const { name, volumes } = series;
        const wikiOf = new Map(volumes.filter(({ row }) => row).map(({ book, row }) => [book.id, JSON.parse(wikis.get(uid, book.id, row.id).data)]));
        const kind = [...wikiOf.values()].every(wiki => wiki.kind === 'nonfiction') ? 'nonfiction' : 'fiction';
        const last = openCount(volumes, all || kind === 'nonfiction') - 1;
        const open = volumes.slice(0, last + 1);
        const sources = {}, groups = new Map();
        for (const [i, item] of open.entries()) for (const [source, meta] of Object.entries(wikiOf.get(item.book.id)?.sources || {})) {
            sources[`B${i + 1}_${source}`] = placed(meta, item);
        }
        const place = new Map(open.map((item, i) => [item.book.id, { item, prefix: `B${i + 1}_` }]));
        for (const { title, group, category, character, aliases, layers } of join(uid, open)) {
            const paragraphs = layers.flatMap(({ bookId, notes }) => notes.map(note => {
                const { item, prefix } = place.get(bookId);
                return { ...note, source: prefix + note.source, pos: placed(note.pos || wikiOf.get(bookId).sources?.[note.source], item) };
            }));
            const heading = group || category;
            if (!groups.has(heading)) groups.set(heading, []);
            groups.get(heading).push({
                title, ...(character ? { character } : {}), aliases: [...aliases], paragraphs, firstPos: earliestWikiPos(paragraphs.map(({ pos }) => pos)),
                layers: layers.map(({ notes, titles: _titles, ...layer }) => ({ ...layer, ...(layer.page ? {} : { notes: notes.map(note => ({ ...note, pos: note.pos || wikiOf.get(layer.bookId).sources?.[note.source] })) }) }))
            });
        }
        const read = volumes.filter(({ row }) => row), newest = read.reduce((top, item) => (item.row.created > top.row.created ? item : top)).row;
        const { language } = wikiOf.values().next().value;
        // Counted over the whole series: what is missing is written for all of it, also where this reader is not yet.
        const subjects = join(uid, volumes), about = new Map(read.map(({ book }) => [book.id, pageModel.bookPage(uid, book.id)]));
        const pages = [...subjects.flatMap(({ layers }) => layers.map(({ page }) => page)), ...about.values()];
        return {
            id, modular: true, series: true, kind, language, seriesName: name, sources, volumes: [], sampled: false,
            provider: newest.provider, model: newest.model, created: newest.created,
            total: subjects.length, pageCount: { written: pages.filter(Boolean).length, missing: pages.filter(page => !page).length },
            groups: [...groups].map(([title, articles]) => ({ title, articles })),
            books: volumes.map(({ book, volume, row }, i) => {
                const meta = wikiOf.get(book.id)?.books?.[0] || {}, page = about.get(book.id);
                const { name: known, author, year, ...told } = page || {};
                return {
                    ...meta, bookId: book.id, title: book.title, volume, ...(known ? { name: known } : {}), ...(author || book.author ? { author: author || book.author } : {}),
                    ...(year ? { year } : {}), ...(row ? { versionId: row.id } : {}), ...(i > last ? { locked: true } : page ? { page: told } : {})
                };
            }),
            boundary: { modular: true, series: true, kind, language, bookCount: volumes.length }
        };
    }

    /** One entry for each series, for the list of saved wikis. */
    function list(uid) {
        return seriesOf(uid).map(({ name, volumes }) => {
            const rows = volumes.flatMap(({ row }) => row || []);
            const newest = rows.reduce((top, row) => (row.created > top.created ? row : top)), first = volumes.find(({ row }) => row).book.id;
            const kind = rows.every(row => row.kind === 'nonfiction') ? 'nonfiction' : 'fiction';
            return {
                bookId: first, id: SERIES_ID + first, created: newest.created, provider: newest.provider, model: newest.model, modular: true, series: true, fromAtlas: false,
                kind, seriesName: name, memberBookIds: volumes.filter(({ row }) => row).map(({ book }) => book.id), boundary: { modular: true, series: true, kind, bookCount: volumes.length }
            };
        });
    }

    const volumesWith = (uid, bookId) => seriesWith(uid, bookId)?.volumes || [];
    /** The wikis a series wiki is drawn from, in the order of the volumes: [{ bookId, versionId, volume }]. */
    const parts = (uid, id) => volumesWith(uid, id.slice(SERIES_ID.length)).flatMap(({ book, volume, row }) => (row ? { bookId: book.id, versionId: row.id, volume } : []));

    /** The same for one entry of the series: the volumes the reader has open that tell of it, each with the `titles` it has there. */
    function partsOf(uid, id, title, { all = false } = {}) {
        const { volumes } = seriesWith(uid, id.slice(SERIES_ID.length)) || { volumes: [] };
        const entry = join(uid, volumes.slice(0, openCount(volumes, all))).find(({ title: known }) => subjectKey(known) === subjectKey(title));
        return (entry?.layers || []).map(({ bookId, volume, titles }) => ({
            bookId, volume, titles, versionId: volumes.find(({ book }) => book.id === bookId).row.id
        }));
    }

    return { list, record, earlier, volumesWith, parts, partsOf };
}

module.exports = { createSeriesWikis, isSeriesId };
