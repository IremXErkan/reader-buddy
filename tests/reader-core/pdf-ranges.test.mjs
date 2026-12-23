import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { openPdfByRanges } from '../../reader-core/pdf-ranges.js';

const requireLocal = createRequire(new URL('../../local/package.json', import.meta.url));
const pdfjs = await import(pathToFileURL(requireLocal.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);

/** A PDF whose pages lie far apart in the file, as "Print to PDF" writes them. */
function spreadPdf(pages, size = 90000) {
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
        `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i * 2} 0 R`).join(' ')}] >>`];
    for (let i = 0; i < pages; i++) {
        const drawing = `% page ${i + 1}\n`.padEnd(size, '0 0 m 9 9 l S\n');
        objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${100 + i} 200] /Contents ${4 + i * 2} 0 R >>`,
            `<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`);
    }
    let file = '%PDF-1.7\n';
    const offsets = objects.map((object, i) => {
        const offset = file.length;
        file += `${i + 1} 0 obj\n${object}\nendobj\n`;
        return offset;
    });
    const xref = file.length;
    file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(file, 'latin1');
}

async function serve(t, file, answer = () => null) {
    const seen = { ranges: [], together: 0, most: 0 };
    const server = http.createServer(async (req, res) => {
        seen.ranges.push(req.headers.range);
        seen.most = Math.max(seen.most, ++seen.together);
        await new Promise(resolve => setTimeout(resolve, 40));
        seen.together--;
        const status = answer(req.headers.range, seen);
        if (status === 'drop') return req.socket.destroy();
        if (status) return res.writeHead(status).end();
        const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        // As Express answers: an end longer than the file is refused.
        if (!from && Number(to) > file.length) return res.writeHead(416, { 'Content-Range': `bytes */${file.length}` }).end();
        const start = from ? Number(from) : file.length - Number(to);
        const end = Math.min(file.length, from && to ? Number(to) + 1 : file.length);
        res.writeHead(206, { 'Content-Range': `bytes ${start}-${end - 1}/${file.length}` }).end(file.subarray(start, end));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { url: `http://127.0.0.1:${server.address().port}/book.pdf`, seen };
}

const session = t => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    return { signal: controller.signal, request: fetch, options: { verbosity: 0 } };
};

test('the parts of a PDF are asked for side by side, its beginning and end first', async t => {
    const file = spreadPdf(12);
    const { url, seen } = await serve(t, file);
    const pdf = await openPdfByRanges(pdfjs, url, session(t));
    assert.equal(pdf.numPages, 12);
    assert.deepEqual(seen.ranges.slice(0, 2).sort(), ['bytes=-65536', 'bytes=0-65535']);
    assert.ok(seen.most >= 4, `at most ${seen.most} requests ran together`);
    const page = await pdf.getPage(7);
    assert.equal(page.getViewport({ scale: 1 }).width, 106);
    assert.ok((await page.getOperatorList()).fnArray.length > 1000);
});

test('a page read piece after piece is fetched ahead in growing parts', async t => {
    const file = spreadPdf(1, 40 * 65536);
    const { url, seen } = await serve(t, file);
    const page = await (await openPdfByRanges(pdfjs, url, session(t))).getPage(1);
    const operators = await page.getOperatorList();
    assert.ok(operators.fnArray.length > 100000);
    assert.ok(seen.ranges.length <= 12, `${seen.ranges.length} requests for 40 parts`);
    const asked = seen.ranges.slice(2).map(range => /(\d+)-(\d+)/.exec(range).slice(1).map(Number)).sort((a, b) => a[0] - b[0]);
    asked.slice(1).forEach(([from], i) => assert.ok(from > asked[i][1], 'no part is fetched twice'));
});

test('a small PDF comes whole with the first answer', async t => {
    const { url, seen } = await serve(t, spreadPdf(3, 2000));
    assert.equal((await openPdfByRanges(pdfjs, url, session(t))).numPages, 3);
    assert.equal(seen.ranges.length, 2);
});

test('a lost part is asked for again; a refused one fails the opening or reaches onError', async t => {
    const file = spreadPdf(6);
    const lost = new Set();
    const flaky = await serve(t, file, range => /^bytes=[1-9]/.test(range) && !lost.has(range) && lost.add(range) ? 'drop' : null);
    assert.equal((await openPdfByRanges(pdfjs, flaky.url, session(t))).numPages, 6);
    assert.ok(lost.size > 0);

    const closed = await serve(t, file, range => /^bytes=[1-9]/.test(range) ? 403 : null);
    await assert.rejects(openPdfByRanges(pdfjs, closed.url, session(t)), { status: 403 });

    let refuse = false;
    const later = await serve(t, file, () => refuse ? 404 : null);
    const error = Promise.withResolvers();
    const pdf = await openPdfByRanges(pdfjs, later.url, { ...session(t), onError: error.resolve });
    refuse = true;
    void pdf.getPage(3).then(page => page.getOperatorList()).catch(() => {});
    assert.equal((await error.promise).status, 404);
});
