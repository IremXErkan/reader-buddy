'use strict';
// The characters a reader can talk to: people of the saved wikis, up to the reading position.

const path = require('node:path');
const { clean, sha256, stripWikiMarkup } = require('../../../utils/text');
const { httpError } = require('../../../utils/http-error');
const { analyzeSeries, visibleBook } = require('../books.service');
const { isWikiPosVisible, normalizeBookCutoff, compareWikiPos, composeSeriesPage, joinPages } = require('../../../../../reader-core/wiki-filter.js');
const { subjectKey, entryTitles } = require('../../../models/wiki-page.model');
const { t } = require('../../../utils/locale');

const MAX_CHARACTERS = 80;
const MAX_PROFILE_CHARS = 9000;
// Wikis from before schema v9 do not mark persons; their group for them is named in one of the output languages.
const CHARACTER_GROUP = /karakter|character|charakter|figuren|personnage|personaje|personagg|personage|персонаж|شخصي/iu;

const nameKey = name => clean(name).normalize('NFKC').toLocaleLowerCase('tr').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const line = ({ text }) => '- ' + stripWikiMarkup(text).slice(0, 700);

function createCharacters({ books, wikiModel, pageModel, model, portraits }) {
    /** Where reading stands in each book of the active book's series, in the order of the volumes; a book not listed
     *  stays closed. In a numbered volume only the earlier ones count: where an unnumbered sibling falls in the story is unknown. */
    function seriesCutoffs(uid, bookId, unlimited) {
        const shelf = books.forUser(uid).filter(book => visibleBook(book, uid));
        const active = shelf.find(book => book.id === bookId);
        if (!active) throw httpError(404, t('server.noBook'));
        const series = analyzeSeries(shelf);
        const group = series.groupOf(active.id), volume = series.seriesOf(active.id)?.volume ?? null;
        const cutoffs = new Map(), scopes = new Set([active.id, group]);
        const place = book => series.seriesOf(book.id)?.volume ?? Infinity;
        for (const book of shelf.sort((a, b) => (place(a) === place(b) ? 0 : place(a) - place(b)))) {
            if (book.id !== active.id && (!group || series.groupOf(book.id) !== group)) continue;
            scopes.add(book.id);
            const other = series.seriesOf(book.id)?.volume ?? null;
            if (unlimited || (volume != null && other != null && other < volume)) cutoffs.set(book.id, { unlimited: true });
            else if (volume == null || book.id === active.id) cutoffs.set(book.id, normalizeBookCutoff(book));
        }
        return { active, scope: group || active.id, scopes, cutoffs };
    }

    /** The books a character may speak from: the ones of the series read so far. */
    function knownBooks(uid, bookId) {
        if (!bookId) return new Set();
        return new Set([bookId, ...[...seriesCutoffs(uid, bookId, false).cutoffs].filter(([, cutoff]) => !cutoff.unread).map(([id]) => id)]);
    }

    function* savedWikis(uid, cutoffs) {
        const read = new Set();
        for (const row of wikiModel.listAllRaw(uid)) {
            if (String(row.id).startsWith('atlas:')) continue;
            let wiki;
            try { wiki = JSON.parse(row.data); } catch { continue; }
            if (!Array.isArray(wiki?.groups) || wiki.kind === 'nonfiction') continue;
            const members = (wiki.books?.length ? wiki.books.map(book => book.bookId) : [row.bookId]).filter(id => cutoffs.has(id) && !read.has(id));
            if (!members.length) continue;
            members.forEach(id => read.add(id));
            yield { wiki, ownerId: wiki.books?.[0]?.bookId || row.bookId, members: new Set(members) };
        }
    }

    function collect(uid, bookId, { unlimited = false } = {}) {
        const { active, scope, scopes, cutoffs } = seriesCutoffs(uid, bookId, unlimited);
        // A book that later joined a series keeps the characters it already had.
        const saved = new Map(model.list(uid).filter(row => scopes.has(row.scope)).map(row => [nameKey(row.name), row]));
        const people = new Map();
        const read = [...cutoffs].filter(([, cutoff]) => !cutoff.unread).map(([id]) => pageModel.pages(uid, id));
        const entryOf = entryTitles(read), titles = new Map(read.flatMap(pages => [...pages.values()].flatMap(({ title, continues }) => [continues, title].filter(Boolean).map(name => [subjectKey(name), name]))));
        const nameOf = title => (entryOf(title) === subjectKey(title) ? title : titles.get(entryOf(title)));
        let wikis = 0;
        for (const { wiki, ownerId, members } of savedWikis(uid, cutoffs)) {
            wikis++;
            const marked = wiki.groups.some(group => group.articles?.some(article => article.character));
            for (const group of wiki.groups) for (const article of group.articles || []) {
                if (marked ? !article.character : !CHARACTER_GROUP.test(group.title || '')) continue;
                const paragraphs = (article.paragraphs || []).flatMap(paragraph => {
                    const pos = paragraph.pos || wiki.sources?.[paragraph.source] || null;
                    const home = pos?.bookId || ownerId;
                    if (!members.has(home) || !isWikiPosVisible(pos, cutoffs.get(home), paragraph.quote)) return [];
                    return [{ ...paragraph, pos, bookId: home }];
                });
                if (!paragraphs.length) continue;
                // A later volume may call them by another name; its page tells whose story it goes on with.
                const name = nameOf(clean(article.title)), key = nameKey(name);
                const person = people.get(key) || { id: saved.get(key)?.id || sha256(`${uid}\n${scope}\n${key}`).slice(0, 32), scope, name: saved.get(key)?.name || name, titles: new Map(), paragraphs: [] };
                person.paragraphs.push(...paragraphs);
                for (const { bookId: home } of paragraphs) person.titles.set(home, new Set(person.titles.get(home)).add(article.title));
                if (['female', 'male'].includes(article.character)) person.gender ||= article.character;
                people.set(key, person);
            }
        }
        const found = [...people.values()].sort((a, b) => b.paragraphs.length - a.paragraphs.length).slice(0, MAX_CHARACTERS);
        const volume = new Map([...cutoffs.keys()].map((id, i) => [id, i]));
        for (const person of found) person.paragraphs.sort((a, b) => volume.get(a.bookId) - volume.get(b.bookId) || compareWikiPos(a.pos, b.pos));
        return { active, wikis, saved, cutoffs, people: found };
    }

    function find(uid, id, bookId, options) {
        const { active, cutoffs, people } = collect(uid, bookId, options);
        return { active, cutoffs, person: people.find(person => person.id === id) || null };
    }

    /** The written pages of a person as one, each volume as far as it has been read, and the volumes that have one. */
    function pageOf(uid, { titles }, cutoffs) {
        const layers = [...cutoffs.keys()].flatMap((bookId, volume) => {
            const pages = [...(titles.get(bookId) || [])].flatMap(title => pageModel.page(uid, bookId, title) || []);
            return pages.length ? [{ bookId, volume, page: joinPages(pages) }] : [];
        });
        return {
            page: composeSeriesPage(layers, (pos, quote) => isWikiPosVisible(pos, cutoffs.get(pos?.bookId), quote)),
            written: new Set(layers.map(({ bookId }) => bookId))
        };
    }
    const told = (page, ...kinds) => (page?.sections || []).filter(({ about }) => kinds.includes(about)).flatMap(({ paragraphs }) => paragraphs);

    function list(uid, bookId, options) {
        const { wikis, saved, people } = collect(uid, bookId, options);
        return {
            hasWiki: wikis > 0,
            characters: people.map(({ id, name, gender }) => {
                const row = saved.get(nameKey(name));
                return { id, name, gender: gender || row?.gender || null, voice: row?.voice || null, art: row?.art || [] };
            })
        };
    }

    /** The saved record; the first use of a listed character creates it. */
    function open(uid, id, bookId, options) {
        const { person } = find(uid, id, bookId, options);
        return person ? model.ensure(uid, person) : model.get(uid, id);
    }

    /** What the role play may rest on: the person as the book has shown them so far. */
    function profile(uid, id, bookId, options) {
        const { name } = model.get(uid, id);
        const { person, cutoffs } = bookId ? find(uid, id, bookId, options) : {};
        if (!person) return { id, name, profile: '' };
        const { page, written } = pageOf(uid, person, cutoffs);
        const notes = person.paragraphs.filter(({ bookId: home }) => !written.has(home));
        const own = page?.quote && nameKey(page.quote.by) === nameKey(name) ? [page.quote.text] : [];
        const says = [...new Set([...own, ...person.paragraphs.flatMap(({ personaTraits = [] }) => personaTraits)])].slice(0, 24);
        const part = (title, lines) => (lines.length ? [title, ...lines] : []);
        const about = [
            ...part('How they stand now:', (page?.lead || []).map(line)),
            ...part('Personality and way of talking:', [...told(page, 'personality'), ...notes.filter(({ personaTraits }) => personaTraits?.length)].map(line)),
            ...(says.length ? ['Words and expressions from the book: ' + says.map(phrase => `“${phrase}”`).join(' ')] : []),
            ...part('Appearance:', told(page, 'look').map(line)),
            ...(page?.links.length ? ['People close to them and ties: ' + page.links.slice(0, 20).map(({ to, relation }) => `${to} (${relation})`).join(', ')] : [])
        ].join('\n').slice(0, MAX_PROFILE_CHARS);
        // What happened to them, book by book; where it does not fit, the oldest goes first.
        const events = [...cutoffs.keys()].flatMap(home => (written.has(home)
            ? told({ sections: (page?.sections || []).filter(({ bookId: of }) => of === home) }, 'story', 'other')
            : notes.filter(({ bookId: of, personaTraits }) => of === home && !personaTraits?.length))).map(line);
        while (events.length && about.length + events.join('\n').length > MAX_PROFILE_CHARS) events.shift();
        return { id, name, profile: [about, ...part('What the reader has learned so far:', events)].filter(Boolean).join('\n') };
    }

    async function draw(uid, { id, bookId, style, run, agyHome, signal, report, unlimited = false }) {
        const { active, cutoffs, person } = find(uid, id, bookId, { unlimited });
        if (!person) throw httpError(404, t('server.noCharacter'));
        model.ensure(uid, person);
        const visual = person.paragraphs.filter(paragraph => paragraph.visualTraits?.length);
        const { page } = pageOf(uid, person, cutoffs);
        const look = {
            name: person.name,
            book: active.title,
            evidence: [...new Set([
                ...visual.flatMap(paragraph => paragraph.visualTraits),
                ...(page?.picture ? [page.picture.text] : []),
                ...[...told(page, 'look'), ...visual, ...person.paragraphs].slice(0, 8).map(paragraph => stripWikiMarkup(paragraph.text).slice(0, 400))
            ])].slice(0, 40)
        };
        const art = style === 'image'
            ? await portraits.image({ look, agyHome, signal, report })
            : await portraits.svg({ look, run });
        signal?.throwIfAborted();
        return model.saveArt(uid, id, style, art);
    }

    return { list, open, profile, knownBooks, draw, art: model.art, setVoice: model.setVoice, forget: model.forget };
}

module.exports = { createCharacters, nameKey };
