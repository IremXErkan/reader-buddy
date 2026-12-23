'use strict';
// The characters a reader can talk to: the people in the saved wikis of the open volume and the ones before it.

const path = require('node:path');
const { clean, sha256, stripWikiMarkup } = require('../../../utils/text');
const { httpError } = require('../../../utils/http-error');
const { analyzeSeries, visibleBook } = require('../books.service');
const { isWikiPosVisible, normalizeBookCutoff, compareWikiPos, filterWikiPage, joinPages } = require('../../../../../reader-core/wiki-filter.js');
const { subjectKey, entryTitles } = require('../../../models/wiki-page.model');
const { t } = require('../../../utils/locale');

const MAX_CHARACTERS = 80;
const MAX_PROFILE_CHARS = 40000;
// The prompt of a character chat names this mark: see `storyNow`.
const NOT_READ = 'NOT READ YET';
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
        // The open book gives all its people from the start; a sibling without a number counts once it has been opened.
        for (const [id, cutoff] of cutoffs) if (id !== active.id && cutoff.unread) cutoffs.delete(id);
        // A book that later joined a series keeps the characters it already had.
        const saved = new Map(model.list(uid).filter(row => scopes.has(row.scope)).map(row => [nameKey(row.name), row]));
        const people = new Map();
        const written = [...cutoffs.keys()].map(id => pageModel.pages(uid, id));
        const entryOf = entryTitles(written), titles = new Map(written.flatMap(pages => [...pages.values()].flatMap(({ title, continues }) => [continues, title].filter(Boolean).map(name => [subjectKey(name), name]))));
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
                    if (!members.has(home)) return [];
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
        const here = ({ paragraphs }) => paragraphs.filter(paragraph => paragraph.bookId === active.id).length;
        const found = [...people.values()].sort((a, b) => here(b) - here(a) || b.paragraphs.length - a.paragraphs.length).slice(0, MAX_CHARACTERS);
        const volume = new Map([...cutoffs.keys()].map((id, i) => [id, i]));
        for (const person of found) person.paragraphs.sort((a, b) => volume.get(a.bookId) - volume.get(b.bookId) || compareWikiPos(a.pos, b.pos));
        return { active, wikis, saved, cutoffs, people: found };
    }

    function find(uid, id, bookId, options) {
        const { active, cutoffs, people } = collect(uid, bookId, options);
        return { active, cutoffs, person: people.find(person => person.id === id) || null };
    }

    /** What each volume says about a person, whole: its written page, and its notes for whatever the page is silent on.
     *  `read` tells whether the reader has come to a statement yet. */
    function volumesOf(uid, { titles, paragraphs }, cutoffs) {
        return [...cutoffs].flatMap(([bookId, cutoff]) => {
            const seen = (pos, quote) => isWikiPosVisible(pos, cutoff, quote);
            const own = paragraphs.filter(paragraph => paragraph.bookId === bookId);
            const pages = [...(titles.get(bookId) || [])].flatMap(title => pageModel.page(uid, bookId, title) || []);
            if (!own.length && !pages.length) return [];
            const page = pages.length ? joinPages(pages) : null, open = page && filterWikiPage(page, seen);
            const known = new Set([...(open?.lead || []), ...(open?.sections || []).flatMap(section => section.paragraphs)].map(({ text }) => text));
            const ties = new Set((open?.links || []).map(({ to, relation }) => `${to} ${relation}`));
            const kindOf = ({ personaTraits, visualTraits }) => (personaTraits?.length ? 'personality' : visualTraits?.length ? 'look' : 'story');
            const about = kind => {
                const written = (page?.sections || []).filter(section => (kind === 'story' ? !['look', 'personality'].includes(section.about) : section.about === kind))
                    .flatMap(section => section.paragraphs).map(({ text }) => ({ text, read: known.has(text) }));
                return written.length ? written : own.filter(paragraph => kindOf(paragraph) === kind).map(({ text, pos, quote }) => ({ text, read: seen(pos, quote) }));
            };
            const traits = field => [...new Set(own.flatMap(paragraph => paragraph[field] || []))];
            return [{
                bookId, picture: page?.picture?.text || null,
                look: about('look'), personality: about('personality'), story: about('story'),
                lead: (page?.lead || []).map(({ text }) => ({ text, read: known.has(text) })),
                links: (page?.links || []).map(({ to, relation }) => ({ text: `${to} (${relation})`, read: ties.has(`${to} ${relation}`) })),
                looks: traits('visualTraits'), says: [...(page?.quote ? [page.quote] : []).map(({ text, by }) => ({ text, by })), ...traits('personaTraits').map(text => ({ text }))]
            }];
        });
    }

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

    /** What the role play rests on: all that the wikis of the open volume and the ones before it say about the person. Who
     *  they are is told without a limit; what happens past the reading position is there too, marked, and the prompt keeps it back. */
    function profile(uid, id, bookId, options) {
        const { name } = model.get(uid, id);
        const { active, person, cutoffs } = bookId ? find(uid, id, bookId, options) : {};
        if (!person) return { id, name, profile: '' };
        const volumes = volumesOf(uid, person, cutoffs), order = [...cutoffs.keys()], now = order.indexOf(active.id);
        const titleOf = home => JSON.stringify(books.get(home)?.title || '');
        const part = (title, lines) => (lines.length ? [title, ...lines] : []);
        const split = (title, entries, write) => [
            ...part(title + ':', write(entries.filter(({ read }) => read))),
            ...part(`${title} (${NOT_READ}):`, write(entries.filter(({ read }) => !read)))
        ];
        const lines = entries => entries.map(line), row = entries => (entries.length ? [entries.map(({ text }) => text).join(', ')] : []);
        const quoted = phrases => phrases.slice(0, 24).map(phrase => `“${phrase}”`).join(' ');
        // The open volume first: how they are there is how they talk.
        const near = [...volumes].sort((a, b) => (b.bookId === active.id) - (a.bookId === active.id) || order.indexOf(b.bookId) - order.indexOf(a.bookId));
        const who = near.map(volume => {
            const says = volume.says.filter(({ by }) => !by || nameKey(by) === nameKey(name)).map(({ text }) => text), at = order.indexOf(volume.bookId);
            const told = [
                ...part('Personality and way of talking:', lines(volume.personality)),
                ...(says.length ? ['Words and expressions from the book: ' + quoted([...new Set(says)])] : []),
                ...part('Appearance:', lines(volume.look)),
                ...(volume.looks.length ? ['The book on their looks: ' + quoted(volume.looks)] : []),
                ...split('How they stand at the end of the book', volume.lead, lines),
                ...split('People close to them and ties', volume.links, row)
            ];
            const heading = at === now ? 'WHO YOU ARE NOW, in the open book' : at < now ? 'WHO YOU WERE EARLIER, in' : 'WHO YOU ARE LATER, in';
            return part(`${heading} ${titleOf(volume.bookId)}:`, told).join('\n');
        }).filter(Boolean);
        const events = volumes.map(volume => part(`WHAT HAPPENED TO YOU in ${titleOf(volume.bookId)}:`, split('Events', volume.story, lines)).join('\n')).filter(Boolean);
        // Where it does not fit, what lies furthest back goes first.
        const size = () => [...who, ...events].join('\n').length;
        while (events.length > 1 && size() > MAX_PROFILE_CHARS) events.shift();
        while (who.length > 1 && size() > MAX_PROFILE_CHARS) who.pop();
        return { id, name, profile: [...who, ...events].join('\n').slice(0, MAX_PROFILE_CHARS) };
    }

    async function draw(uid, { id, bookId, style, run, record, tool, agyHome, signal, report, unlimited = false }) {
        const { active, cutoffs, person } = find(uid, id, bookId, { unlimited });
        if (!person) throw httpError(404, t('server.noCharacter'));
        model.ensure(uid, person);
        // They are drawn as the open volume shows them; what only another one tells of their looks stands behind it, by its title.
        const volumes = volumesOf(uid, person, cutoffs).sort((a, b) => (b.bookId === active.id) - (a.bookId === active.id));
        const words = ({ text }) => stripWikiMarkup(text).slice(0, 400);
        const looks = volumes.map(volume => [...volume.looks, ...(volume.picture ? [volume.picture] : []), ...volume.look.slice(0, 8).map(words)]
            .map(text => (volume.bookId === active.id ? text : `(${books.get(volume.bookId)?.title}) ${text}`))).flat();
        const look = {
            name: person.name,
            book: active.title,
            evidence: [...new Set([...looks, ...(looks.length < 8 ? person.paragraphs.slice(0, 8 - looks.length).map(words) : [])])].slice(0, 40)
        };
        const art = style === 'image' && tool ? await portraits.image({ look, tool, signal, report })
            : style === 'image' ? await record(turn => portraits.image({ look, agyHome, signal, report, turn }))
            : await portraits.svg({ look, run });
        signal?.throwIfAborted();
        return model.saveArt(uid, id, style, art);
    }

    return { list, open, profile, knownBooks, draw, art: model.art, setVoice: model.setVoice, forget: model.forget };
}

module.exports = { createCharacters, nameKey };
