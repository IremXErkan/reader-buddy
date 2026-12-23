'use strict';

const { groupLibrarySeries } = require('../../../../../reader-core/wiki-sources.js');
const { clean } = require('../../../utils/text');

const EARLIER_CHARS = 40000;
const list = value => (Array.isArray(value) ? value : []);

/** Books of one series form one unit, read volume by volume; every other book is a unit of its own.
 *  `known` holds series an earlier map already found, for volumes whose titles do not show the order. */
function readingUnits(targets, known = []) {
    const byId = new Map(targets.map(target => [target.id, target]));
    const unitOf = new Map();
    for (const { books } of groupLibrarySeries(targets.map(({ id, title }) => ({ id, title })), known)) {
        const unit = books.map(({ bookId, order }) => ({ target: byId.get(bookId), order }));
        for (const { target } of unit) unitOf.set(target.id, unit);
    }
    return [...new Set(targets.map(target => unitOf.get(target.id) || [{ target, order: 1 }]))];
}

const firstSentence = text => /^.*?[.!?…](?=\s|$)/u.exec(text)?.[0] || text;
const DETAIL = [text => text, firstSentence, () => ''];

/** What the next volume may know of the volumes before it: every note title, with as much of the summaries
 *  as fits. The oldest volumes lose their detail first. */
function earlierVolumes(documents, limit = EARLIER_CHARS) {
    const volumes = documents.map(doc => ({
        title: doc.title,
        detail: 0,
        concepts: (list(doc.notes).length ? list(doc.notes).filter(note => !note.exercise) : list(doc.wikiEntries))
            .map(note => ({ title: clean(note.title), summary: clean(note.text || note.excerpt || '') }))
            .filter(note => note.title),
        themes: [...new Set(list(doc.themes).map(theme => clean(theme.title)).filter(Boolean))]
    })).filter(volume => volume.concepts.length || volume.themes.length);
    const shown = volume => ({
        title: volume.title,
        concepts: volume.concepts.map(({ title, summary }) => {
            const text = DETAIL[volume.detail](summary);
            return text ? { title, summary: text } : { title };
        }),
        ...(volume.themes.length ? { themes: volume.themes } : {})
    });
    const size = () => JSON.stringify(volumes.map(shown)).length;
    while (size() > limit) {
        const next = volumes.find(volume => volume.detail < DETAIL.length - 1);
        if (!next) break;
        next.detail++;
    }
    while (volumes.length > 1 && size() > limit) volumes.shift();
    return volumes.map(shown);
}

module.exports = { readingUnits, earlierVolumes };
