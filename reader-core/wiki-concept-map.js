// The concept map of a wiki: the book, or one of its subjects, in the middle and what it is bound to around it.
// Every tie carries its name and direction ("Harry Potter → owl → Hedwig"), so the map can be read aloud,
// whether the book tells a story or explains an idea. The boxes stand in columns: nothing can overlap.

import { t } from '../frontend/src/i18n/index.js';
import { wikiKey, plainWikiText } from './wiki-links.js';
import { node, button, icon } from './wiki-page.js';

const CARDS = 12;
const TIES_PER_CARD = 2;
const svgNS = 'http://www.w3.org/2000/svg';

/** What each subject is bound to: the ties its own page names, in their order, then those only other pages name.
 *  Subjects without a page are bound to what their notes mention, without a name for it. */
export function conceptTies(entries) {
    const idOf = new Map(entries.map(({ id, title }) => [wikiKey(title), id]));
    const ties = new Map(entries.map(({ id }) => [id, new Map()]));
    const add = (from, to, relation, out) => {
        if (from !== to && ties.has(from) && ties.has(to) && !ties.get(from).has(to)) ties.get(from).set(to, { id: to, relation, out });
    };
    const named = entries.flatMap(({ id, page }) => (page?.links || []).map(link => [id, idOf.get(wikiKey(link.to)), link.relation]));
    for (const [from, to, relation] of named) add(from, to, relation, true);
    for (const [from, to, relation] of named) add(to, from, relation, false);
    for (const { id, page, links } of entries) {
        if (page) continue;
        for (const [to, kind] of links) if (kind === 'out' || kind === 'in') {
            add(id, to, '', kind === 'out');
            add(to, id, '', kind !== 'out');
        }
    }
    return ties;
}

/** How much a subject matters in this book: what is told about it, and how many others lead to it. */
export function conceptWeights(entries, ties) {
    return new Map(entries.map(({ id, paragraphs, page }) => [id,
        paragraphs.length + (page ? page.refs.length / 6 : 0) + 0.6 * [...ties.get(id).values()].filter(tie => !tie.out).length]));
}

/** The subjects that show best what a book is about: the weightiest, but not all of one kind. */
export function mainConcepts(entries, weights, count = CARDS) {
    const left = [...entries], perKind = new Map(), chosen = [];
    while (left.length && chosen.length < count) {
        const worth = entry => weights.get(entry.id) / (1 + 0.3 * (perKind.get(entry.group) || 0));
        const best = left.reduce((top, entry) => (worth(entry) > worth(top) ? entry : top));
        left.splice(left.indexOf(best), 1);
        perKind.set(best.group, (perKind.get(best.group) || 0) + 1);
        chosen.push(best);
    }
    return chosen;
}

/**
 * `root` gets the map of `entries`, with the `title` of the book or, as `series`, of its series in the middle first;
 * `openPage(entry)` leaves for a subject's page;
 * `thumbnail(entry)` gives a promise of its picture's address, or null; `onFocus(entry)` hears what stands in the middle.
 */
export function mountConceptMap(root, { title: bookTitle, series = false, entries, focus = null, openPage, thumbnail = () => null, onFocus = () => {} }) {
    const ties = conceptTies(entries), weights = conceptWeights(entries, ties);
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    const trail = [];
    let current = focus;

    const stage = node('div', '', 'concept-stage');
    const hint = node('p', '', 'concept-hint');
    const bar = node('div', '', 'concept-bar');
    const steps = node('div', '', 'concept-steps');
    const search = node('input');
    const names = node('datalist');
    names.id = 'wiki-concept-names';
    names.append(...entries.map(({ title }) => { const option = node('option'); option.value = title; return option; }));
    Object.assign(search, { type: 'search', placeholder: t('conceptMap.find'), autocomplete: 'off' });
    search.setAttribute('list', names.id);
    search.setAttribute('aria-label', t('conceptMap.findLabel'));
    search.onchange = search.oninput = () => {
        const found = entries.find(({ title }) => wikiKey(title) === wikiKey(search.value));
        if (found) { search.value = ''; show(found); }
    };
    bar.append(steps, search, names);
    root.replaceChildren(bar, stage, hint);

    function show(entry, { back = false, focusCenter = true } = {}) {
        if (!back && entry !== current) trail.push(current);
        current = entry;
        draw();
        onFocus(entry);
        if (focusCenter) stage.querySelector('.concept-center h3').focus({ preventScroll: true });
    }

    function picture(entry, className) {
        const loading = thumbnail(entry);
        if (!loading) return [];
        const image = node('img', '', className);
        image.alt = '';
        loading.then(url => { image.src = url; }, () => image.remove());
        return [image];
    }

    function card(entry, tie, side) {
        const item = node('li', '', 'concept-card');
        item.dataset.side = side;
        if (tie?.relation) {
            const relation = node('span', tie.relation, 'concept-relation');
            relation.dataset.out = String(tie.out);
            item.append(relation);
        }
        const open = button('', () => show(entry), 'concept-name');
        const text = node('span');
        text.append(node('strong', entry.title));
        if (entry.page?.type) text.append(node('small', entry.page.type));
        open.append(...picture(entry, 'concept-thumb'), text);
        item.append(open);
        const more = [...ties.get(entry.id).values()].filter(({ id, relation, out }) => out && relation && id !== current?.id).slice(0, TIES_PER_CARD);
        if (more.length) {
            const list = node('ul', '', 'concept-more');
            for (const { id, relation } of more) {
                const line = node('li');
                line.append(relation, ' ', button(byId.get(id).title, () => show(byId.get(id))));
                list.append(line);
            }
            item.append(list);
        }
        return item;
    }

    function center() {
        const box = node('article', '', 'concept-center');
        const title = node('h3', current?.title || bookTitle);
        title.tabIndex = -1;
        if (!current) {
            box.classList.add('is-book');
            box.append(title, node('p', t(series ? 'conceptMap.introSeries' : 'conceptMap.introBook', { count: entries.length })));
            return box;
        }
        box.append(...picture(current, 'concept-portrait'), title);
        if (current.page?.type) box.append(node('p', current.page.type, 'wiki-type'));
        const lead = (current.page?.lead || current.paragraphs.slice(0, 1)).map(({ text }) => text).join(' ');
        if (lead) box.append(node('p', plainWikiText(lead), 'concept-lead'));
        box.append(button(t('conceptMap.openPage'), () => openPage(current), 'concept-open'));
        return box;
    }

    function draw() {
        const around = current
            ? [...ties.get(current.id).values()].sort((a, b) => (b.out - a.out) || (a.out ? 0 : weights.get(b.id) - weights.get(a.id)))
                .slice(0, CARDS).map(tie => ({ entry: byId.get(tie.id), tie }))
            : mainConcepts(entries, weights).map(entry => ({ entry, tie: null }));
        const sides = { left: node('ul', '', 'concept-side'), right: node('ul', '', 'concept-side') };
        const size = { left: 0, right: 0 };
        for (const { entry, tie } of around) {
            const side = size.right <= size.left ? 'right' : 'left';
            const item = card(entry, tie, side);
            size[side] += 2 + item.querySelectorAll('.concept-more li').length;
            sides[side].append(item);
        }
        const lines = document.createElementNS(svgNS, 'svg');
        lines.setAttribute('aria-hidden', 'true');
        stage.classList.toggle('is-book', !current);
        stage.replaceChildren(lines, sides.left, center(), sides.right);
        steps.replaceChildren();
        if (trail.length) {
            const last = trail.at(-1);
            const back = button('', () => { trail.pop(); show(last, { back: true }); });
            back.append(icon('arrow-left'), last ? last.title : bookTitle);
            steps.append(back);
        }
        if (current && (trail.length !== 1 || trail[0])) {
            const whole = button('', () => { trail.length = 0; show(null, { back: true }); });
            whole.append(icon('circle-nodes'), t('conceptMap.whole'));
            steps.append(whole);
        }
        const example = current && around.find(({ tie }) => tie.relation);
        hint.textContent = example
            ? t('conceptMap.readArrows') + ' ' + (example.tie.out ? [current.title, example.tie.relation, example.entry.title]
                : [example.entry.title, example.tie.relation, current.title]).join(' → ') + '.'
            : '';
        hint.hidden = !example;
        connect();
    }

    /** Lines from the middle to each card, drawn where the columns stand. */
    function connect() {
        const lines = stage.querySelector('svg'), middle = stage.querySelector('.concept-center');
        lines.replaceChildren();
        const area = stage.getBoundingClientRect(), box = middle.getBoundingClientRect();
        const stacked = getComputedStyle(stage).flexDirection === 'column' || !area.width;
        stage.classList.toggle('is-stacked', stacked);
        if (stacked) return;
        lines.setAttribute('viewBox', `0 0 ${area.width} ${area.height}`);
        for (const side of ['left', 'right']) {
            const cards = [...stage.querySelectorAll(`.concept-card[data-side=${side}]`)];
            cards.forEach((item, i) => {
                const name = item.querySelector('.concept-name').getBoundingClientRect(), relation = item.querySelector('.concept-relation');
                const out = relation?.dataset.out !== 'false';
                const reach = Math.min(box.height * 0.7, cards.length * 26);
                const from = {
                    x: (side === 'right' ? box.right : box.left) - area.left,
                    y: box.top - area.top + box.height / 2 + (cards.length > 1 ? (i / (cards.length - 1) - 0.5) * reach : 0)
                };
                const to = { x: (side === 'right' ? name.left : name.right) - area.left, y: name.top - area.top + name.height / 2 };
                const bend = (from.x + to.x) / 2;
                const path = document.createElementNS(svgNS, 'path');
                path.setAttribute('d', `M${from.x} ${from.y}C${bend} ${from.y} ${bend} ${to.y} ${to.x} ${to.y}`);
                lines.append(path);
                if (!relation) return;
                const tip = out ? to : from, way = (side === 'right') === out ? 1 : -1;
                const head = document.createElementNS(svgNS, 'path');
                head.setAttribute('class', 'concept-arrow');
                head.setAttribute('d', `M${tip.x} ${tip.y}l${-8 * way} -4.5v9z`);
                lines.append(head);
                // The words stand on the middle of their line.
                const from0 = item.getBoundingClientRect();
                relation.style.maxWidth = Math.max(48, Math.abs(to.x - from.x) - 24) + 'px';
                relation.style.left = bend + area.left - from0.left + 'px';
                relation.style.top = (from.y + to.y) / 2 + area.top - from0.top + 'px';
            });
        }
    }

    const resized = new ResizeObserver(connect);
    resized.observe(stage);
    draw();
    onFocus(current);
    return {
        show: entry => show(entry, { focusCenter: false }),
        dispose() { resized.disconnect(); root.replaceChildren(); }
    };
}
