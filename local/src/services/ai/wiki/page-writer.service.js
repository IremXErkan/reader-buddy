'use strict';
// Writes the page of each wiki subject: one connected text with a fact box, sections and named links,
// drawn from the book's own passages. The reading has found the subjects, so no model reads the book again.

const { clean, sha256 } = require('../../../utils/text');
const { mapWindow } = require('../../../utils/map-window');
const { httpError } = require('../../../utils/http-error');
const { t } = require('../../../utils/locale');
const { subjectKey } = require('../../../models/wiki-page.model');
const { stripWikiMarkup } = require('../../../utils/text');
const { PAGE_VERSION, normalizeLanguage, buildNamesPrompt, buildPagesPrompt, buildBookPrompt } = require('./prompts');
const { computeParagraphPos, locateQuoteOffset, tagEvidencePassages, excerptForPassage } = require('./wiki.service');
const { structured } = require('./library-agent.service');

// Characters of book text a page may rest on: more for a subject the reading noted often or the book keeps naming.
const BASE_EVIDENCE = 2500;
const EVIDENCE_PER_NOTE = 1800;
const EVIDENCE_PER_MENTION = 40;
const MAX_EVIDENCE = 30000;
const WINDOW_CHARS = 800;
const DESCRIBING_PASSAGES = 4;
// Subjects below this share a call with others from the same part of the book.
const SOLO_EVIDENCE = 7000;
const CALL_OUTPUT = 5000;
const MAX_NAMES = 8;
const MAX_FOLLOW_UPS = 2;
// Passage numbers start here, so that a counted note is never taken for a passage.
const FIRST_NUMBER = 101;
// So many of the lines under an entry have to name a subject before the two are taken for one.
const SHARED_NAME = 0.2;
// A used-up limit or a lost account comes back with every further call; anything else concerns one call only.
const LASTING = new Set([401, 403, 409, 429]);

const list = value => (Array.isArray(value) ? value : []);
const said = value => (typeof value === 'string' || typeof value === 'number' ? clean(value) : '');
// Names and headings stand without the backticks a model puts around code; in running text those stay.
const bare = text => clean(text).replace(/`/gu, '');
const pageLength = evidence => 1000 + evidence * 0.2;
const PARAGRAPH = 350;
const pause = () => new Promise(resolve => { setImmediate(resolve); });

const SENTENCE_END = /[.!?…]["'”’»)\]]*\s+(?!\p{Ll})/gu;

/** The passages of a book in reading order, for each of its sentences the passage it stands in, and the way from a
 *  place in the text to its sentence, from a wiki citation to its passage. */
function openPassages(sources) {
    const passages = [...tagEvidencePassages(sources).index.values()];
    const sentences = [];
    const homes = new Map();
    passages.forEach(({ source, start, text }, i) => {
        const id = source.meta?.pdf ? 'p' + source.meta.page : 's' + (source.meta?.section ?? 0);
        if (!homes.has(id)) homes.set(id, { source, first: sentences.length, starts: [] });
        for (const offset of [0, ...[...text.matchAll(SENTENCE_END)].map(end => end.index + end[0].length)]) {
            homes.get(id).starts.push(start + offset);
            sentences.push(i);
        }
    });
    const at = ({ first, starts }, offset) => {
        let low = 0, high = starts.length - 1;
        while (low < high) {
            const middle = (low + high + 1) >> 1;
            if (starts[middle] <= offset) low = middle;
            else high = middle - 1;
        }
        return first + low;
    };
    return {
        passages,
        sentences,
        homes: [...homes.values()],
        at,
        cited({ pos, quote }) {
            const home = pos && homes.get(pos.pdf ? 'p' + pos.page : 's' + (pos.section ?? 0));
            if (!home) return -1;
            const offset = pos.pdf ? locateQuoteOffset(home.source.text, clean(quote).replace(/^…|…$/gu, '')) : pos.sectionChar;
            return sentences[at(home, Math.max(0, offset || 0))];
        }
    };
}

const plainMarks = text => text.replace(/[\u2018\u2019\u02BC]/gu, "'").replace(/\u00A0/gu, ' ').replace(/İ/gu, 'i');
const isLetter = char => !!char && /[\p{L}\p{N}]/u.test(char);

/** The sentences in which the book uses a name. A name with a capital is looked for as written;
 *  a longer word may carry an ending, a short one may not ("Ron" is not "Ronan"). */
function searcher({ homes, at }) {
    const texts = homes.map(home => {
        const text = plainMarks(home.source.text);
        return { home, text, lower: text.toLowerCase() };
    });
    return name => {
        const asWritten = /\p{Lu}/u.test(name);
        const needle = asWritten ? plainMarks(name) : plainMarks(name).toLowerCase();
        const endings = /[\p{L}\p{N}]*$/u.exec(needle)[0].length >= 5;
        const found = new Set();
        for (const { home, text, lower } of texts) {
            const hay = asWritten ? text : lower;
            for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
                if (!isLetter(hay[i - 1]) && (endings || !isLetter(hay[i + needle.length]))) found.add(at(home, i));
            }
        }
        return found;
    };
}

function subjectsOf(groups) {
    return list(groups).flatMap(group => list(group.articles).map(article => ({
        key: subjectKey(article.title),
        title: article.title,
        category: group.title,
        character: article.character || null,
        paragraphs: list(article.paragraphs)
    }))).filter(subject => subject.key && subject.paragraphs.length);
}

/** Chooses for every subject what its page will rest on: what the reading cited, the first appearances, the
 *  places that describe it, then the most telling passages spread evenly through the rest of the book. */
async function gatherEvidence(subjects, book, { names, describing }) {
    const { passages, sentences } = book;
    const search = searcher(book);
    const count = list => {
        const inSentence = new Uint8Array(sentences.length), inPassage = new Uint16Array(passages.length);
        for (const word of new Set(list)) for (const s of search(word)) { inSentence[s]++; inPassage[sentences[s]]++; }
        return { inSentence, inPassage };
    };
    // A person is looked for with the words for beings alone: a room or a wood beside them is not what they look like.
    const beings = count(describing.beings);
    await pause();
    const anything = count([...describing.beings, ...describing.things]);
    await pause();
    const known = new Map();
    // How many subjects a sentence and a passage name.
    const company = new Uint8Array(sentences.length);
    const crowd = new Uint8Array(passages.length);
    for (const subject of subjects) {
        subject.cited = [...new Set(subject.paragraphs.map(book.cited).filter(i => i >= 0))].sort((a, b) => a - b);
        subject.hits = new Map();
        subject.named = new Set();
        subject.printed = [];
        for (const name of names.get(subject.key) || []) {
            if (!known.has(name)) { known.set(name, search(name)); await pause(); }
            const found = new Set([...known.get(name)].map(s => sentences[s]));
            const weight = Math.log(1 + passages.length / Math.max(1, found.size));
            if (found.size) subject.printed.push(name);
            for (const i of found) subject.hits.set(i, (subject.hits.get(i) || 0) + weight);
            for (const s of known.get(name)) subject.named.add(s);
        }
        for (const i of subject.hits.keys()) if (crowd[i] < 255) crowd[i]++;
        for (const s of subject.named) if (company[s] < 255) company[s]++;
    }
    const opens = [];
    sentences.forEach((i, s) => { opens[i] ??= s; });
    for (const subject of subjects) {
        const budget = Math.min(MAX_EVIDENCE, BASE_EVIDENCE + EVIDENCE_PER_NOTE * subject.paragraphs.length + EVIDENCE_PER_MENTION * subject.hits.size);
        const picked = new Set();
        let size = 0;
        const around = center => {
            for (let i = center - 1; i <= center + 1; i++) {
                if (picked.has(i) || passages[i]?.source !== passages[center].source) continue;
                picked.add(i);
                size += passages[i].text.length;
            }
        };
        subject.cited.forEach(around);
        const hits = [...subject.hits.keys()].sort((a, b) => a - b);
        // A description names its subject in the same sentence, or stands near the name and says "he" or "it". The more
        // of the book names a subject, the less that says: a main character stands beside everybody's description.
        const nearby = 0.5 * (1 - hits.length / passages.length);
        const { inSentence, inPassage } = subject.character ? beings : anything;
        const describes = new Map();
        for (const hit of hits) for (let i = Math.max(0, hit - 2); i <= hit + 2; i++) {
            if (!(inPassage[i] >= 3) || describes.has(i) || passages[i].source !== passages[hit].source) continue;
            let telling = 0;
            for (let s = opens[i]; sentences[s] === i; s++) {
                const own = subject.named.has(s);
                telling += inSentence[s] * (own ? 1 : nearby) / (1 + (company[s] - own) / 2);
            }
            describes.set(i, telling);
        }
        const best = [...describes.keys()].sort((a, b) => describes.get(b) - describes.get(a)).slice(0, DESCRIBING_PASSAGES);
        const first = hits.slice(0, 3);
        // However much was noted, the page also needs what its subject is like and how it enters the book.
        const room = Math.max(budget, size + BASE_EVIDENCE);
        for (let turn = 0; turn < DESCRIBING_PASSAGES; turn++) for (const i of [best[turn], first[turn]]) {
            if (i !== undefined && size < room) around(i);
        }
        const rest = hits.filter(i => !picked.has(i));
        const windows = Math.max(0, Math.floor((budget - size) / WINDOW_CHARS));
        const telling = i => subject.hits.get(i) + 0.5 * crowd[i];
        if (rest.length <= windows) rest.forEach(around);
        else for (let w = 0; w < windows; w++) {
            const stretch = rest.slice(Math.floor(w * rest.length / windows), Math.floor((w + 1) * rest.length / windows));
            if (stretch.length) around(stretch.reduce((top, i) => (telling(i) > telling(top) ? i : top)));
        }
        subject.evidence = [...picked].sort((a, b) => a - b);
        subject.size = size;
    }
    return subjects;
}

/** One call for each large subject; small ones that lie close together in the book share theirs. */
function planCalls(subjects) {
    const large = subjects.filter(({ size }) => size > SOLO_EVIDENCE).sort((a, b) => b.size - a.size).map(subject => [subject]);
    const small = subjects.filter(({ size }) => size <= SOLO_EVIDENCE)
        .sort((a, b) => (a.evidence[0] ?? 0) - (b.evidence[0] ?? 0));
    const shared = [];
    let expected = Infinity;
    for (const subject of small) {
        const length = pageLength(subject.size);
        if (expected + length > CALL_OUTPUT) { shared.push([]); expected = 0; }
        shared.at(-1).push(subject);
        expected += length;
    }
    return [...large, ...shared];
}

/** The passages of a call under running numbers, a line with "…" where the book was skipped. */
function numberPassages(subjects, passages) {
    const chosen = [...new Set(subjects.flatMap(({ evidence }) => evidence))].sort((a, b) => a - b);
    const parts = [];
    chosen.forEach((i, n) => {
        const { source, text } = passages[i];
        if (parts.at(-1)?.source !== source) parts.push({ source, lines: [] });
        else if (chosen[n - 1] !== i - 1) parts.at(-1).lines.push('…');
        parts.at(-1).lines.push(`[${FIRST_NUMBER + n}] ${text}`);
    });
    const numbers = new Map(chosen.map((i, n) => [i, FIRST_NUMBER + n]));
    return { chosen, numbers, parts: parts.map(({ source, lines }) => ({ part: source.id, text: lines.join('\n') })) };
}

const NUMBERS = /\s*\[(\d{3,}(?:\s*[-–,;]\s*\d{3,})*)\]/gu;
/** What is known from the volumes before has no number, and an answer then names its source in words: "[before]",
 *  "[noted, 129]". It stands where the numbers stand, behind a sentence or at the end of the line. */
const SOURCE = String.raw`\[(?!\d{3,}(?:\s*[-–,;]\s*\d{3,})*\])([\p{L}\d][\p{L}\p{N}\s.,;’'–-]{0,59})\](?!\])`;
const WORDED = new RegExp(String.raw`(?:(?<=[.!?…])\s*|(?<=[”"»\]])\s+)${SOURCE}|\s+${SOURCE}(?=[.!?…”"»]*\s*$)`, 'gu');
const withNumbers = line => line.replace(WORDED, (_, behind, last) => {
    const numbers = (behind || last).match(/\d{3,}/gu);
    return numbers ? ` [${numbers.join(', ')}]` : '';
});
const refsOf = numbers => numbers.split(/[,;]/u);
const TAG = /^@(page|title|author|year|type|quote|by|lead|fact|look|personality|story|section|link|picture|end)(?![\p{L}\p{N}])\s*:?\s*(.*)$/iu;
const CHARACTER_SECTIONS = ['@look', '@personality', '@story', '@story', '@section'];
const SECTIONS = { look: 'look', personality: 'personality', story: 'story', section: 'other' };
/** The two halves of a fact or a tie; the bar between them sometimes arrives as a colon. */
const halves = text => (/^(.*?)\s*\|\s*(.*)$/u.exec(text) || /^(.*?)\s*:\s+(.*)$/u.exec(text) || []).slice(1);
/** "Hair | white": such a pair without its tag is not a sentence of the page. */
const STRAY_PAIR = /^[^|.!?()]{1,80}\|[^|]{1,160}(?<![.!?])$/u;

/** The sentences of a line, each with the numbers that follow it. */
function sentences(line) {
    const parts = line.replace(/(\s*\[[\d\s,;–-]+\])([.!?…”"»]+)/gu, '$2$1').split(NUMBERS);
    return parts.flatMap((text, i) => (i % 2 || !text.trim() ? [] : [{ text: text.trim(), refs: parts[i + 1] ? refsOf(parts[i + 1]) : [] }]));
}

/** The page without what an answer said again when it was asked for more. */
function saidOnce(page) {
    const once = (items, ...fields) => [...new Map(items.map(item => [JSON.stringify(fields.map(field => item[field])), item])).values()];
    const sections = new Map();
    for (const { title, about, paragraphs } of page.sections) {
        const key = JSON.stringify([about, title]), same = title && sections.get(key);
        if (same) same.paragraphs.push(...paragraphs);
        else sections.set(title ? key : sections.size, { title, about, paragraphs });
    }
    return {
        ...page, lead: once(page.lead, 'text'), card: once(page.card, 'label', 'value'), links: once(page.links, 'relation', 'to'),
        sections: [...sections.values()].map(section => ({ ...section, paragraphs: once(section.paragraphs, 'text') }))
    };
}

/** The pages of an answer in the form the prompt asks for: a tag opens each line, the passage numbers close it. */
function readPages(answer) {
    const pages = new Map();
    let page = null, section = null, opened = '';
    for (const raw of String(answer || '').split(/\r?\n/u)) {
        const line = withNumbers(raw.replace(/\*\*/gu, '').trim());
        const [, name, rest = line] = TAG.exec(line) || [];
        const tag = name?.toLowerCase() || (line && opened);
        // A heading may stand on the line below its tag; a line with numbers there is already the text.
        const below = !name && !!tag && (line.length > 100 || line.search(NUMBERS) >= 0);
        if (line) opened = name && !rest && SECTIONS[tag] ? tag : '';
        if (tag === 'page') {
            const id = Number(/\d+/u.exec(rest)?.[0] ?? pages.size);
            if (!pages.has(id)) pages.set(id, { id, lead: [], card: [], sections: [], links: [] });
            page = pages.get(id);
            section = null;
            continue;
        }
        if (tag === 'end') page = null;
        if (!page || !line || line.startsWith('```') || (!tag && line.startsWith('@'))) continue;
        const refs = [];
        const text = (tag ? rest : line).replace(NUMBERS, (_, numbers) => { refs.push(...refsOf(numbers)); return ''; }).trim();
        if (!text || (!tag && STRAY_PAIR.test(text))) continue;
        if (tag === 'lead' || (!tag && !section && page.lead.length)) { page.lead.push(...sentences(tag ? rest : line)); continue; }
        const [before, after] = halves(text);
        if (SECTIONS[tag]) page.sections.push(section = { title: below ? '' : text, about: SECTIONS[tag], paragraphs: below ? [{ text, refs }] : [] });
        else if (['type', 'by', 'title', 'author', 'year'].includes(tag)) page[tag] = text;
        else if (tag === 'quote' || tag === 'picture') page[tag] = { text, refs };
        else if (tag === 'fact') { if (before && after) page.card.push({ label: before, value: after, refs }); }
        else if (tag === 'link') { if (before && after) page.links.push({ relation: before, to: after, refs }); }
        else if (section) section.paragraphs.push({ text, refs });
    }
    return [...pages.values()].map(saidOnce);
}

/** The pages of one call. What an answer leaves out is asked for in the same conversation, where the passages
 *  lie already. */
async function askPages(run, prompt, count, meta) {
    let text = '', asked = 0, about = 0;
    const missing = () => {
        const there = new Map(readPages(text).map(page => [page.id, page]));
        return Array.from({ length: count }, (_, id) => id).flatMap(id => {
            const page = there.get(id);
            if (!page?.lead.length && !page?.sections.length) return [{ id, what: '@page ' + id }];
            return [['lead', '@lead'], ['card', '@fact lines'], ['sections', 'sections'], ['links', '@link lines']]
                .filter(([part]) => !page[part].length).map(([, name]) => ({ id, what: `the ${name} of @page ${id}` }));
        });
    };
    const followUp = answer => {
        const broken = !/^@end/imu.test(answer) && !/\]\s*$/u.test(answer);
        // An answer that goes straight to its lines means the page it was asked about.
        text += `\n@page ${about}\n` + (broken ? String(answer).replace(/\n[^\n]*$/u, '') : answer);
        if (asked++ >= MAX_FOLLOW_UPS) return null;
        if (broken) {
            about = [...text.matchAll(/^@page[^\n\d]*(\d+)/gimu)].at(-1)[1];
            return 'Your answer broke off. Begin with the tag of the page you were on, write the line that was cut once more in full, and go on from there in the same form, to @end.';
        }
        const open = missing();
        about = open[0]?.id;
        return open.length ? `Still missing: ${open.map(({ what }) => what).join(', ')}. Write all of this now and nothing else, in the same form: @page with its id, then its lines, each with its tag, and at the end @end.` : null;
    };
    const answer = await run(prompt, { ...meta, followUp });
    if (!asked) followUp(answer);
    const open = missing();
    if (open.length) console.warn(`[wiki-pages] ${meta.label} without ${open.map(({ what }) => what).join(', ')}`);
    return readPages(text);
}

/** The way from the numbers in an answer to `refs`, which holds what they stand for (`refOf`) in the order of their use. */
function citations(count, refOf) {
    const refs = [], placeOf = new Map();
    const cite = value => {
        const numbers = value.flatMap(item => {
            const [from, to] = String(item ?? '').match(/\d+/gu)?.map(Number) || [];
            return from && to > from && to - from < 12 ? Array.from({ length: to - from + 1 }, (_, i) => from + i) : from ? [from] : [];
        }).map(n => n - FIRST_NUMBER).filter(n => n >= 0 && n < count);
        return [...new Set(numbers)].sort((a, b) => a - b).map(n => {
            if (!placeOf.has(n)) placeOf.set(n, refs.push(refOf(n)) - 1);
            return placeOf.get(n);
        });
    };
    return { refs, cite };
}

/** A page as the model wrote it, with its numbers turned into places in the book. Null when nothing can be read.
 *  `known` holds the subjects of the wiki by all their names. */
function pageFrom(raw, subject, { chosen, passages, known }) {
    const passageOf = [];
    const { refs, cite } = citations(chosen.length, n => {
        const { source, start, text } = passages[chosen[n]];
        passageOf.push(chosen[n]);
        return { source: source.id, quote: excerptForPassage(text), pos: computeParagraphPos(source, start) };
    });
    // Without a source of its own a text waits until all of the page's passages have been read.
    const own = subject.evidence.at(-1);
    const latest = own == null ? null : computeParagraphPos(passages[own].source, passages[own].start);
    const placed = (entry, value) => {
        const found = cite(value);
        return { ...entry, refs: found, ...(found.length || !latest ? {} : { pos: latest }) };
    };
    const prose = ({ text, refs: at }) => placed({ text: clean(text) }, at);
    const lead = raw.lead.map(prose);
    const sections = raw.sections.filter(({ paragraphs }) => paragraphs.length).map(section => ({
        title: bare(section.title), about: section.about, paragraphs: section.paragraphs.map(prose)
    }));
    if (!lead.length && !sections.length) return null;
    const card = raw.card.map(({ label, value, refs: at }) => placed({ label: bare(label), value: clean(value) }, at));
    // A quotation counts only as the book prints it; of "…," said Hagrid only what is said is kept.
    const quoteFrom = ({ text: words = '' } = {}) => {
        const spoken = [...words.matchAll(/[“„«"]([^“”„«»"]+)[”“»"]/gu)];
        const text = clean(spoken.length === 1 ? spoken[0][1] : words).replace(/^["“”„«»]+|["“”„«»]+$/gu, '').replace(/[,;]$/u, '');
        const home = text.length > 3 ? chosen.findIndex(i => plainMarks(passages[i].text).includes(plainMarks(text))) : -1;
        return home < 0 ? null : { text, by: bare(raw.by || ''), refs: cite([FIRST_NUMBER + home]) };
    };
    // A tie to a person has to rest on a place that names them: a model is quick to take somebody else from the list,
    // and Ron's mother became the only mother it could find there. Somebody the wiki has no page for keeps the name.
    const nearby = (at, holds) => at.some(ref => [-2, -1, 0, 1, 2].some(step => holds(passageOf[ref] + step)));
    const printed = (name, at) => name.split(/\s+/u).filter(word => /^\p{Lu}.{2}/u.test(word)).some(word =>
        nearby(at, i => plainMarks(passages[i]?.text || '').includes(plainMarks(word))));
    const linked = new Set([subject.key]);
    const links = raw.links.flatMap(({ relation, to, refs: at }) => {
        const other = known.get(subjectKey(to)), key = other?.key || subjectKey(to);
        if (!key || linked.has(key)) return [];
        const both = other ? chosen.findIndex(i => other.hits.has(i) && subject.evidence.includes(i)) : -1;
        const link = placed({ to: other?.title || bare(to), relation: bare(relation), ...(other ? {} : { outside: true }) },
            cite(at).length || both < 0 ? at : [FIRST_NUMBER + both]);
        if (other ? other.character && other.hits.size && !nearby(link.refs, i => other.hits.has(i)) : !printed(link.to, link.refs)) return [];
        linked.add(key);
        return [link];
    });
    const picture = raw.picture ? prose(raw.picture) : null;
    return { type: bare(raw.type || ''), quote: quoteFrom(raw.quote), lead, card, sections, links, picture, refs };
}

/** The page of the book itself, resting on the places of its `notes`. */
function bookPageFrom(raw, notes) {
    const { refs, cite } = citations(notes.length, n => ({ quote: notes[n].quote, pos: notes[n].pos }));
    const last = notes.at(-1).pos;
    const prose = ({ text, refs: at }) => {
        const found = cite(at);
        return { text: clean(text), refs: found, ...(found.length ? {} : { pos: last }) };
    };
    const lead = raw.lead.map(prose);
    const sections = raw.sections.filter(({ paragraphs }) => paragraphs.length).map(({ title, about, paragraphs }) => ({ title: bare(title), about, paragraphs: paragraphs.map(prose) }));
    if (!lead.length || !sections.length) return null;
    const year = /^\d{3,4}$/u.exec(clean(raw.year || ''))?.[0];
    return {
        ...(raw.title ? { name: bare(raw.title) } : {}), ...(raw.author ? { author: bare(raw.author) } : {}), ...(year ? { year } : {}),
        quote: null, lead, card: [], sections, links: [], picture: null, refs
    };
}

/** What the encyclopedia of a series said about a subject until now, short enough to stand beside its passages. */
function standing(page) {
    const plain = ({ text }) => stripWikiMarkup(text);
    const about = part => page.sections.filter(section => section.about === part).flatMap(({ paragraphs }) => paragraphs.map(plain)).join(' ');
    return {
        lead: page.lead.map(plain).join(' '), facts: page.card.map(({ label, value }) => `${label} | ${stripWikiMarkup(value)}`),
        ...(about('look') ? { look: about('look') } : {}), ...(about('personality') ? { personality: about('personality') } : {})
    };
}

/** Whether one word names this person of an earlier volume: "Moody" is Alastor Moody, "Fred" not the page of Fred and George. */
const shortFor = (key, { character, titles }) => character && !key.includes(' ') && titles.some(title =>
    title.split(/\s+/u).every(word => /^\P{L}*\p{Lu}/u.test(word)) && subjectKey(title).split(' ').includes(key));

/** The entry of the series each subject of this volume goes on from: the one that has borne its title. Else, while no
 *  other subject has that entry, the one the model names or the only person the title is short for, if the passages
 *  under it use a name that this book uses too. */
function continued(subjects, earlier, same) {
    const entries = new Map([...earlier.flatMap(entry => entry.titles.map(title => [subjectKey(title), entry])), ...earlier.map(entry => [subjectKey(entry.title), entry])]);
    const found = new Map(), taken = new Set();
    const goOn = (key, entry) => { found.set(key, entry); taken.add(entry); };
    for (const { key } of subjects) if (entries.has(key)) goOn(key, entries.get(key));
    subjects.forEach(({ key, character, printed }, id) => {
        if (found.has(key)) return;
        const fuller = character ? earlier.filter(entry => shortFor(key, entry)) : [];
        const entry = entries.get(subjectKey(said(same?.[id]))) || (fuller.length === 1 ? fuller[0] : null);
        if (!entry || taken.has(entry)) return;
        const names = printed.map(name => plainMarks(name)), quotes = list(entry.page?.refs).map(({ quote }) => plainMarks(quote));
        if (quotes.filter(quote => names.some(name => quote.includes(name))).length >= Math.max(2, quotes.length * SHARED_NAME)) goOn(key, entry);
    });
    return found;
}

// Part of a proper name stands for its owner ("Hagrid"); a title that describes ("the owl's cage") counts only in full.
const properName = title => title.split(/\s+/u).every(word => word.length < 4 || /^\P{L}*\p{Lu}/u.test(word));

/** Marks where a page first names another subject as [[title|words]]: the screen links it once that subject is
 *  visible. */
function mentionMarker(subjects, namesOf) {
    const fold = name => plainMarks(name).toLowerCase();
    const partOf = (name, { title }) => properName(title) && ` ${fold(title)} `.includes(` ${fold(name)} `);
    const length = ({ title }) => title.split(/\s+/u).length;
    const owners = new Map();
    for (const subject of subjects) for (const name of namesOf.get(subject.key)) {
        const key = fold(name), title = name === subject.title;
        if (key.length < 3 || (!title && !partOf(name, subject))) continue;
        const known = owners.get(key);
        // A title outranks a name; a name that two subjects share points to neither.
        if (!known || (title && !known.title)) owners.set(key, { subject, name, title });
        else if (known.subject !== subject && known.title === title) known.subject = null;
    }
    const entries = [...owners.values()].filter(({ subject }) => subject).sort((a, b) => b.name.length - a.name.length);
    if (!entries.length) return (_, page) => page;
    const words = entries.map(({ name }) => plainMarks(name).replace(/[.*+?^$(){}|[\]\\]/gu, '\\$&')
        .replace(/['iİ]/gu, char => (char === "'" ? "['’ʼ]" : '[iİ]')) + (/[\p{L}\p{N}]{5,}$/u.test(name) ? '\\p{Ll}{0,9}' : ''));
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(word => `(${word})`).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
    return (own, page) => {
        const marked = () => {
            const seen = new Set([own.key]), inFull = own.title ? [own] : [];
            const mention = text => text.replace(pattern, (match, ...groups) => {
                const { subject, name, title } = entries[groups.findIndex(group => group !== undefined)];
                if (title) inFull.push(subject);
                // A name counts as the book writes it: "Ron", not a word that only looks like it. And it stands for
                // whom the text has called by their full name before, if that is somebody else who bears it; "Fred"
                // beside "Fred and George Weasley" is still Fred.
                if (seen.has(subject.key) || (!title && (!plainMarks(match).startsWith(plainMarks(name))
                    || inFull.some(other => other.key !== subject.key && partOf(name, other) && length(other) <= length(subject))))) return match;
                seen.add(subject.key);
                return match === subject.title ? `[[${match}]]` : `[[${subject.title}|${match}]]`;
            });
            // Code stays whole: `fork()` leads to the page of fork, a line of a program leads nowhere.
            const code = span => {
                const words = span.slice(1, -1), { subject } = owners.get(fold(words.replace(/\(\s*\)$/u, ''))) || {};
                if (!subject || seen.has(subject.key)) return span;
                seen.add(subject.key);
                return `[[${subject.title}|${words}]]`;
            };
            return text => text.split(/(`[^`]+`)/u).map((part, i) => (i % 2 ? code(part) : mention(part))).join('');
        };
        const inText = marked(), inCard = marked();
        return {
            ...page,
            lead: page.lead.map(entry => ({ ...entry, text: inText(entry.text) })),
            card: page.card.map(row => ({ ...row, value: inCard(row.value) })),
            sections: page.sections.map(section => ({
                ...section, paragraphs: section.paragraphs.map(entry => ({ ...entry, text: inText(entry.text) }))
            }))
        };
    };
}

/** Writes the pages of the wiki's subjects (`groups`) that `skip` does not hold back and hands each to `save` as
 *  soon as it is there. An answer that cannot be read leaves its pages missing; a limit or a lost account stops the
 *  work. `cached` keeps every answer, so a job that goes on later does not ask twice. `amend` hears where a page that
 *  was written before stands now: its heading and the entry it goes on from. After a remark of the reader `settled`
 *  names the headings under which the pages stay that the remark does not concern. In a series `earlier` holds the entries of
 *  the volumes before this one ({ title, titles, group, character, page }), on which the pages of this volume build, and `own` asks for a
 *  page of the book itself ({ notes, author, save }). `single`: a few entries were asked for by themselves. */
async function writePages({ title, groups, sources, language, run, cached, save, signal, concurrency = 1, report = () => {}, skip = () => false, single = false, amend = () => {}, settled = null, earlier = [], own = null }) {
    const lang = normalizeLanguage(language);
    const all = subjectsOf(groups);
    const subjects = all.filter(subject => !skip(subject.title));
    const book = openPassages(sources.filter(source => source.text));
    const total = subjects.length + (own ? 1 : 0);
    if (!total || !book.passages.length) return { written: 0, missing: total };
    let written = 0;
    report({ done: 0, total });

    const kept = (prompt, about, compute) => cached(sha256(`${PAGE_VERSION}:${prompt}`), compute).catch(error => {
        if (LASTING.has(error.statusCode) || !error.statusCode) throw error;
        console.warn(`[wiki-pages] ${title} · ${about}: ${error.message}`);
        return null;
    });

    // Asked for all subjects at once, so that a job that goes on finds its answer again.
    const naming = {
        title, language: lang,
        subjects: all.map((subject, id) => ({
            id, title: subject.title, category: subject.category,
            quotes: [...new Set(subject.paragraphs.map(({ quote }) => clean(quote)))].slice(0, 2)
        }))
    };
    const namesPrompt = buildNamesPrompt({
        ...naming, earlier: earlier.length ? { titles: earlier.map(entry => entry.title), headings: [...new Set(earlier.map(({ group }) => group).filter(Boolean))] } : null
    });
    const words = answer => list(answer).map(said).filter(word => word.length > 1).slice(0, 60);
    const askNames = () => structured(run, namesPrompt, data => (data.names && typeof data.names === 'object' ? {
        names: data.names, groups: list(data.groups), same: data.same,
        describing: { beings: words(data.describing?.beings), things: words(data.describing?.things) }
    } : null), { label: `[${title} · ${t('server.callNames')}]` }, { signal });
    // Every page of the volumes before changes what is asked. Entries written one by one go on with the names of the first
    // time, or each of them would pay for all names again; the writing of everything asks anew and moves them to its headings.
    const found = await kept(single ? buildNamesPrompt({ ...naming, earlier: null }) : namesPrompt, 'adlar', askNames);
    const namesOf = new Map(all.map((subject, id) => [subject.key, [...new Set([
        ...list(found?.names[id]).map(said), subject.title
    ])].filter(name => name.length > 1).slice(0, MAX_NAMES)]));
    const headings = new Map();
    for (const { title: heading, subjects: ids } of found?.groups || []) for (const id of list(ids)) {
        if (said(heading) && all[id] && !headings.has(all[id].key)) headings.set(all[id].key, said(heading));
    }
    /** The heading under which most of these stand. */
    const usual = found => found.sort((a, b) => found.filter(heading => heading === b).length - found.filter(heading => heading === a).length)[0];
    const headingOf = ({ key, title: name, category }) => {
        if (settled?.(name)) return settled(name);
        const own = headings.get(key);
        // Beside pages that stay, a new one goes where those stand that the answer puts under its heading.
        const beside = own && settled ? all.filter(other => headings.get(other.key) === own).flatMap(other => settled(other.title) || []) : [];
        // A subject the answer left out stands where most of those stand that the reading put beside it.
        return usual(beside) || own || usual(all.filter(other => other.category === category).flatMap(other => settled?.(other.title) || headings.get(other.key) || [])) || category;
    };
    await gatherEvidence(all, book, { names: namesOf, describing: found?.describing || { beings: [], things: [] } });
    const entryOf = continued(all, earlier, found?.same);
    const standsAt = subject => {
        const entry = entryOf.get(subject.key);
        return { group: headingOf(subject), ...(entry && subjectKey(entry.title) !== subject.key ? { continues: entry.title } : {}) };
    };
    if (found && !settled && !single) for (const subject of all) if (skip(subject.title)) amend(subject.title, standsAt(subject));

    // A tie may call a subject by another of its names; one that two subjects share leads to neither.
    const known = new Map();
    for (const subject of all) for (const key of namesOf.get(subject.key).map(subjectKey)) {
        known.set(key, known.has(key) && known.get(key) !== subject ? null : subject);
    }
    for (const subject of all) known.set(subject.key, subject);
    const mark = mentionMarker(all, namesOf);
    const done = () => report({ done: ++written, total });
    async function writeOwn() {
        const { notes, author, before } = own;
        const prompt = buildBookPrompt({ title, author, before, language: lang, notes: notes.map((note, i) => `[${FIRST_NUMBER + i}] ${note.title}: ${stripWikiMarkup(note.text)}`) });
        const raw = await kept(prompt, 'kitabın sayfası', async () => {
            const answer = await run(prompt, { label: `[${title} · ${t('server.callBook')}]` });
            const [page] = readPages('@page 0\n' + String(answer).replace(/^@end.*$/gimu, ''));
            if (!page?.lead.length || !page.sections.length) throw httpError(422, t('server.noPageInAnswer'));
            return page;
        });
        const page = raw && bookPageFrom(raw, notes);
        if (!page) return;
        own.save({ ...mark({ key: '' }, page), language: lang, version: PAGE_VERSION });
        done();
    }
    async function write(group) {
        signal?.throwIfAborted();
        if (group === own) return writeOwn();
        const { chosen, numbers, parts } = numberPassages(group, book.passages);
        const prompt = buildPagesPrompt({
            title, language: lang, titles: all.map(subject => subject.title), passages: parts,
            subjects: group.map(({ key, title: name, character, paragraphs, size }, id) => ({
                id, title: name, ...(character ? { sections: CHARACTER_SECTIONS } : {}), paragraphs: Math.round(pageLength(size) / PARAGRAPH),
                ...(entryOf.get(key)?.page ? { before: standing(entryOf.get(key).page) } : {}),
                noted: paragraphs.map(note => `${note.text} [${numbers.get(book.cited(note)) || '–'}]`)
            }))
        });
        const about = group.map(subject => subject.title).join(', ').slice(0, 80);
        const answer = await kept(prompt, about, async () => {
            const pages = await askPages(run, prompt, group.length, { pages: group.length, label: `[${title} · ${about}]` });
            if (!pages.length) throw httpError(422, t('server.noPageInAnswer'));
            return pages;
        });
        for (const raw of answer || []) {
            const subject = group[raw.id];
            const page = subject && pageFrom(raw, subject, { chosen, passages: book.passages, known });
            if (!page) continue;
            save(subject.title, { ...mark(subject, page), title: subject.title, ...standsAt(subject), language: lang, version: PAGE_VERSION });
            done();
        }
    }
    await mapWindow([...(own ? [own] : []), ...planCalls(subjects)], concurrency, write);
    return { written, missing: total - written };
}

module.exports = { writePages, subjectsOf, readPages };
