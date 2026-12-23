import test from 'node:test';
import assert from 'node:assert/strict';
import { conceptTies, conceptWeights, mainConcepts } from '../../reader-core/wiki-concept-map.js';

const page = (links, refs = 6) => ({ links: links.map(([relation, to]) => ({ relation, to, refs: [0] })), refs: Array(refs).fill({}) });
const entry = (id, title, group, more = {}) => ({ id, title, group, paragraphs: [{}], links: new Map(), ...more });

test('ties carry the name a page gives them, and the other end sees them from its own side', () => {
    const entries = [
        entry(0, 'Simülakr', 'Kavramlar', { page: page([['karşıtı', 'Gerçek'], ['örneği', 'Disneyland'], ['ustası', 'Yok Böyle Biri']]) }),
        entry(1, 'Gerçek', 'Kavramlar', { page: page([['yerini alan', 'simülakr']]) }),
        entry(2, 'Disneyland', 'Örnekler', { page: page([]) })
    ];
    const ties = conceptTies(entries);
    assert.deepEqual([...ties.get(0).values()], [{ id: 1, relation: 'karşıtı', out: true }, { id: 2, relation: 'örneği', out: true }]);
    // Its own word for the tie counts, not the one the other page has for it.
    assert.deepEqual([...ties.get(1).values()], [{ id: 0, relation: 'yerini alan', out: true }]);
    assert.deepEqual([...ties.get(2).values()], [{ id: 0, relation: 'örneği', out: false }]);
});

test('a subject that has no page yet is tied to what its notes mention', () => {
    const ties = conceptTies([
        entry(0, 'Süreç', 'Kavramlar', { links: new Map([[1, 'out'], [2, 'C3']]) }), entry(1, 'İş parçacığı', 'Kavramlar'), entry(2, 'Çekirdek', 'Kavramlar')
    ]);
    assert.deepEqual([...ties.get(0).values()], [{ id: 1, relation: '', out: true }]);
    assert.deepEqual([...ties.get(1).values()], [{ id: 0, relation: '', out: false }]);
    assert.equal(ties.get(2).size, 0);
});

test('the map of a whole book shows its weightiest subjects, but not only one kind of them', () => {
    const people = Array.from({ length: 8 }, (_, i) => entry(i, 'Kişi ' + i, 'Kişiler', { paragraphs: Array(10 - i).fill({}) }));
    const entries = [...people, entry(8, 'Yer', 'Yerler', { paragraphs: Array(4).fill({}) }), entry(9, 'Süs', 'Yerler')];
    const chosen = mainConcepts(entries, conceptWeights(entries, conceptTies(entries)), 5).map(({ title }) => title);
    assert.equal(chosen[0], 'Kişi 0');
    assert.ok(chosen.includes('Yer') && !chosen.includes('Süs'), chosen.join(', '));
    assert.equal(mainConcepts(entries.slice(0, 2), conceptWeights(entries, conceptTies(entries)), 5).length, 2);
});
