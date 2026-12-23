// One subject of a wiki as an encyclopedia page: a fact box with its picture, then lead, sections and ties.
// Every text keeps the lines of the book it rests on behind the name of their place.

import { t } from '../frontend/src/i18n/index.js';

const LINK = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu;
const LANGUAGE_CODES = {
    Türkçe: 'tr', English: 'en', Deutsch: 'de', Français: 'fr', Español: 'es',
    Italiano: 'it', Português: 'pt', Русский: 'ru', العربية: 'ar'
};
/** Sections a page needs before a list of them helps. */
const CONTENTS_FROM = 4;
/** What of a chapter's title still stands beside a sentence. */
const CHAPTER_CHARS = 30;

export const languageCode = language => LANGUAGE_CODES[language] || '';

export function node(tag, text, className) {
    const item = document.createElement(tag);
    if (text) item.textContent = text;
    if (className) item.className = className;
    return item;
}

export function button(text, onclick, className) {
    const item = node('button', text, className);
    item.type = 'button';
    item.onclick = onclick;
    return item;
}

export function icon(name) {
    const item = node('i', '', 'fa-solid fa-' + name);
    item.setAttribute('aria-hidden', 'true');
    return item;
}

/** `text` in pieces, what stands between backticks as code. */
export const withCode = text => text.split(/`([^`]+)`/u).map((part, i) => (i % 2 ? node('code', part) : part)).filter(Boolean);

/** The address of a place in a book: the quoted line itself is looked for and marked there. */
export function placeUrl({ bookId, pdf, page, section, quote }) {
    const params = new URLSearchParams({ from: 'wiki' });
    if (pdf) params.set('page', String(page || 1));
    else if (Number.isInteger(section)) params.set('ch', String(section));
    const line = String(quote || '').replace(/^…|…$/gu, '').trim().slice(0, 80);
    if (line) params.set('find', line);
    return '/book/' + encodeURIComponent(bookId) + '?' + params;
}

/** A chapter by the name the book's own contents give it (`chapters`), else by the number of its section. */
export function chapterName(chapters, section) {
    const title = chapters?.findLast(chapter => chapter.section <= section)?.title;
    if (!title) return t('wikiView.chapter', { n: section + 1 });
    return title.length <= CHAPTER_CHARS ? title : title.slice(0, CHAPTER_CHARS).replace(/\s+\S*$/u, '') + '…';
}

/** In a series a place is told with its volume, as the bar above the wiki names it. */
export const volumeMark = n => t('wikiPage.volumeMark', { n });
const inVolume = pos => (pos?.volume != null ? volumeMark(pos.volume) + ' · ' : '');

export const pageName = n => t('wikiPage.page', { n });
export const percent = n => t('wikiPage.percent', { n });

/** One place as a link into the book names it; `chapters(pos)` gives the contents of its book. */
export const placeName = (pos, chapters) => inVolume(pos) + (pos?.pdf ? pageName(pos.page || 1) : chapterName(chapters(pos), pos?.section ?? 0));

function placesLabel(refs, chapters) {
    const volumes = new Map();
    for (const { pos } of refs) volumes.set(pos?.volume, [...(volumes.get(pos?.volume) || []), pos]);
    return [...volumes.values()].map(all => {
        const { pdf } = all[0] || {}, places = [...new Set(all.map(pos => (pdf ? pos?.page || 1 : pos?.section ?? 0)))].sort((a, b) => a - b);
        const names = [...new Set(pdf ? places : places.map(section => chapterName(chapters(all[0]), section)))];
        const most = pdf ? 4 : 2;
        return inVolume(all[0]) + (pdf ? t('wikiPage.pagesShort') + ' ' : '') + (names.length > most ? names.slice(0, most - 1).join(', ') + ' … ' + names.at(-1) : names.join(', '));
    }).join(' · ');
}

/**
 * The page of `entry`, for a reader who has come as far as `entry.page` was filtered.
 * `link(title, words)` gives the way to another subject, or null while that one is still hidden;
 * `art` is how the picture stands: { load, busy, error, draw, remove }, for a book { cover }, the address of its cover;
 * `talk` is the address of a chat with a character; `showOnMap` leaves for the concept map around the subject;
 * `chapters(pos)` are the contents of the book a place lies in: [{ section, title }]; `partOf(section)` tells under what a
 * section stands together with its neighbours: { name, title, to } with `to` the entry its title leads to, or null.
 */
export function renderWikiPage(entry, { bookId, chapters, link, art, talk, showOnMap, partOf = () => null }) {
    const { page } = entry;
    const refsOf = item => item.refs.map(i => page.refs[i]).filter(Boolean);

    function prose(tag, text, className) {
        const item = node(tag, '', className);
        let start = 0;
        for (const match of text.matchAll(LINK)) {
            const words = match[2] || match[1];
            item.append(...withCode(text.slice(start, match.index)), link(match[1], words) || words);
            start = match.index + match[0].length;
        }
        item.append(...withCode(text.slice(start)));
        return item;
    }

    function evidence(refs) {
        const list = node('ul', '', 'wiki-evidence');
        for (const { pos, quote } of refs) {
            const item = node('li');
            const open = node('a', placeName(pos, chapters) + ' · ' + t('wikiPage.openInBook'));
            open.href = placeUrl({ bookId, ...pos, quote });
            item.append(node('q', quote), ' ', open);
            list.append(item);
        }
        return list;
    }

    /** `item`, ending in the name of its place; a click unfolds the quoted lines below `anchor`. */
    function sourced(item, entryRefs, anchor = item) {
        const refs = refsOf(entryRefs);
        if (!refs.length) return item;
        let quotes = null;
        const toggle = button(placesLabel(refs, chapters), () => {
            if (quotes) quotes.remove();
            else anchor.after(quotes = evidence(refs));
            if (!quotes.isConnected) quotes = null;
            toggle.setAttribute('aria-expanded', String(!!quotes));
        }, 'wiki-source');
        toggle.setAttribute('aria-expanded', 'false');
        toggle.setAttribute('aria-label', t('wikiPage.sourceLabel', { place: toggle.textContent }));
        item.append(item.textContent ? '\u2002' : '', toggle);
        return item;
    }

    /** Draws at once where one account can; with more of them the reader says which, in `place`, for it spends that account. */
    function askPainter(place) {
        const { painters = [] } = art;
        if (painters.length < 2) return art.draw(painters[0]?.id);
        const before = [...place.childNodes], choice = node('div', '', 'wiki-painters');
        const back = () => { place.replaceChildren(...before); place.querySelector('button')?.focus(); };
        choice.setAttribute('role', 'group');
        choice.setAttribute('aria-label', t('wikiPage.whoDraws'));
        choice.append(node('p', t('wikiPage.whoDraws')),
            ...painters.map(({ id, name }) => button(name, () => art.draw(id), 'wiki-draw')),
            button(t('wikiPage.cancelDrawing'), back));
        choice.onkeydown = event => { if (event.key === 'Escape') { event.stopPropagation(); back(); } };
        place.replaceChildren(choice);
        choice.querySelector('button').focus();
    }

    function picture() {
        const figure = node('figure', '', 'wiki-picture');
        if ('cover' in art) {
            const image = node('img');
            image.alt = t('wikiPage.coverOf', { title: entry.title });
            image.src = art.cover;
            figure.classList.add('is-cover');
            figure.append(image);
        } else if (art.busy) {
            figure.classList.add('is-busy');
            const state = node('p', art.busy);
            state.setAttribute('role', 'status');
            figure.append(icon('palette'), state, node('small', t('wikiPage.drawingHint')));
        } else if (art.load) {
            const image = node('img');
            image.alt = entry.title;
            figure.append(image);
            art.load().then(url => { image.src = url; }, () => figure.replaceChildren(node('p', t('wikiPage.pictureFailed'))));
            const actions = node('div', '', 'wiki-picture-actions');
            actions.append(button(t('wikiPage.redraw'), () => askPainter(actions)), button(t('wikiPage.removePicture'), art.remove));
            const caption = node('figcaption', t('wikiPage.pictureCaption'));
            caption.append(actions);
            figure.append(caption);
        } else {
            figure.classList.add('is-empty');
            if (art.error) {
                const problem = node('p', art.error);
                problem.setAttribute('role', 'alert');
                figure.append(problem);
            }
            const add = button('', () => askPainter(figure), 'wiki-draw');
            add.append(icon('palette'), t(art.error ? 'wikiPage.retry' : 'wikiPage.addPicture'));
            figure.append(add);
        }
        return figure;
    }

    function factBox() {
        const box = node('aside', '', 'wiki-card');
        box.setAttribute('aria-label', t('wikiPage.factBox', { title: entry.title }));
        if (art.cover !== null) box.append(picture());
        if (page.card.length) {
            const facts = node('dl');
            for (const { label, value, refs } of page.card) {
                const row = node('div');
                row.title = refs.map(i => page.refs[i]?.quote).filter(Boolean)[0] || '';
                row.append(node('dt', label), prose('dd', value));
                facts.append(row);
            }
            box.append(facts);
        }
        if (talk) {
            const chat = node('a', '', 'wiki-talk');
            chat.href = talk;
            chat.setAttribute('aria-label', t('wikiPage.talkTo', { name: entry.title }));
            chat.append(icon('comment'), t('wikiPage.talk'));
            box.append(chat);
        }
        return box;
    }

    function quotation({ text, by, refs }) {
        const block = node('blockquote', '', 'wiki-quote');
        const source = node('footer', by);
        block.append(node('p', /[“”"«»]/u.test(text) ? text : `“${text}”`), sourced(source, { refs }, block));
        return block;
    }

    function ties() {
        const section = node('section', '', 'wiki-ties');
        const list = node('ul');
        for (const { to, relation, refs, outside } of page.links) {
            // Somebody without a page of their own is only named; in a series another volume may have given them one.
            const target = link(to, to) || (outside && node('b', to));
            if (!target) continue;
            const item = node('li');
            item.title = refs.map(i => page.refs[i]?.quote).filter(Boolean)[0] || '';
            item.append(node('span', relation), target);
            list.append(item);
        }
        if (!list.childElementCount) return [];
        const map = button('', showOnMap, 'wiki-back');
        map.append(icon('circle-nodes'), t('wikiPage.showOnMap'));
        section.append(node('h4', t('wikiPage.ties')), list, map);
        return [section];
    }

    const sections = [];
    for (const item of page.sections) {
        const part = partOf(item), texts = item.paragraphs.map(paragraph => sourced(prose('p', paragraph.text), paragraph));
        if (!part || sections.at(-1)?.title !== part.name) {
            const section = node('section'), heading = node('h4');
            heading.append(part ? (part.to && link(part.to, part.title)) || part.title : item.title);
            section.append(heading);
            sections.push({ title: part ? part.name : item.title, section });
        }
        sections.at(-1).section.append(...(part ? [node('h5', item.title)] : []), ...texts);
    }
    const contents = sections.length < CONTENTS_FROM ? [] : [node('nav', '', 'wiki-contents')];
    for (const list of contents) {
        list.setAttribute('aria-label', t('wikiPage.contents'));
        for (const { title, section } of sections) {
            list.append(button(title, () => section.scrollIntoView({ behavior: 'smooth', block: 'start' })));
        }
    }
    // One paragraph on the screen; the reader has as many of its sentences as the passages behind them.
    const lead = { text: page.lead.map(({ text }) => text).join(' '), refs: [...new Set(page.lead.flatMap(({ refs }) => refs))] };
    const head = node('header');
    head.append(node('h3', entry.title));
    if (page.type) head.append(node('p', page.type, 'wiki-type'));
    return [
        head,
        factBox(),
        ...(page.quote ? [quotation(page.quote)] : []),
        ...(lead.text ? [sourced(prose('p', lead.text, 'wiki-lead'), lead)] : []),
        ...(entry.note ? [node('p', entry.note, 'wiki-empty-filter')] : []),
        ...contents,
        ...sections.map(({ section }) => section),
        ...ties()
    ];
}
