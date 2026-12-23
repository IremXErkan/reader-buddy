'use strict';

const { parentPort, workerData } = require('node:worker_threads');

// Only regex matching happens here. No model-generated code or filesystem paths.
try {
    const { texts, pattern, literal, ignoreCase, skip, limit } = workerData;
    const expression = literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern;
    const regex = new RegExp(expression, ignoreCase ? 'giu' : 'gu');
    const hits = [];
    let seen = 0, more = false;
    outer: for (let index = 0; index < texts.length; index++) {
        regex.lastIndex = 0;
        let match;
        while ((match = regex.exec(texts[index]))) {
            if (seen++ >= skip) {
                if (hits.length === limit) { more = true; break outer; }
                hits.push({ index, offset: match.index, length: match[0].length });
            }
            if (!match[0].length) regex.lastIndex += texts[index].codePointAt(regex.lastIndex) > 0xffff ? 2 : 1;
        }
    }
    parentPort.postMessage({ hits, nextOffset: more ? skip + hits.length : null });
} catch (error) {
    parentPort.postMessage({ error: 'Geçersiz arama ifadesi: ' + error.message });
}
