import test from 'node:test';
import assert from 'node:assert/strict';
import { entryForNote } from '../../reader-core/wiki-links.js';

const passage = 'They had never heard Hagrid talk about his brief spell in Azkaban before.';
const groups = [
    { title: 'People', articles: [
        { title: 'Harry Potter', character: 'male', paragraphs: [] }, { title: 'Rubeus Hagrid', character: 'male', paragraphs: [] },
        { title: 'Lucius Malfoy', character: 'male', paragraphs: [] }, { title: 'Draco Malfoy', character: 'male', paragraphs: [] }
    ] },
    { title: 'Other', articles: [
        { title: 'Malfoy Manor', paragraphs: [] }, { title: 'Patronus Charm', paragraphs: [] }, { title: 'Process', paragraphs: [] },
        { title: 'Dementors', aliases: ['Azkaban guards'], paragraphs: [{ text: '', quote: passage + ' After a pause' }] }
    ] }
];
const entry = note => entryForNote(groups, note)?.title || null;

test('a note of the map leads to the entry it is about', () => {
    assert.equal(entry({ title: "Hagrid's Experience in Azkaban", quote: passage }), 'Rubeus Hagrid', 'a part of a name that only one person has');
    assert.equal(entry({ title: 'Anything', wikiArticle: 'patronus charm' }), 'Patronus Charm');
    assert.equal(entry({ title: 'Azkaban Guards' }), 'Dementors');
    assert.equal(entry({ title: 'Death Eater Meeting at Malfoy Manor' }), 'Malfoy Manor');
    assert.equal(entry({ title: 'Process Groups' }), 'Process');
    assert.equal(entry({ title: 'A brief spell', quote: passage }), 'Dementors', 'the same passage');
});

test('a note without an entry of its own leads to none', () => {
    assert.equal(entry({ title: 'Flame-Freezing Charm' }), null, 'a word of a thing does not name it');
    assert.equal(entry({ title: 'The Malfoy family' }), null, 'a name several people share');
    assert.equal(entry({ title: 'Processing' }), null);
    assert.equal(entryForNote(undefined, { title: 'x' }), null);
});
