'use strict';
// Library Knowledge Atlas & Obsidian Vault orchestrator:
// classifies books, extracts bounded text (triggering mid-tier OCR for missing scanned pages),
// runs incremental review/synthesis, and synchronizes per-user Markdown vault + search index.

const { createReadStream, existsSync } = require('node:fs');
const { readFile, stat, open } = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { archiveTexts, htmlText, archivePreview } = require('../../../../book-search');
const { pdfSearchText } = require('../../../../../reader-core/reader-search.js');
const { isStructuralHeading } = require('../../../../../reader-core/wiki-sources.js');
const { atlasDocToWiki } = require('../../../../../reader-core/wiki-library.js');
const { createLibraryModel } = require('../../../models/library.model');
const { createWikiModel, readingScope, earlierScope, isEarlier } = require('../../../models/wiki.model');
const { httpError } = require('../../../utils/http-error');
const { textKey, t, withLocale, worded } = require('../../../utils/locale');
const { clean, sha256 } = require('../../../utils/text');
const { mapWindow } = require('../../../utils/map-window');
const { classifyBooks, review, weave, synthesizeIncremental, chunkLimitForModelLimits, generateVisualMap, buildTopicIndex } = require('./library-agent.service');
const { seriesLimitFor } = require('./series-threads.service');
const { readingUnits, earlierVolumes } = require('./series-order.service');
const { PROMPT_SCHEMA_VERSION, DEFAULT_LANGUAGE, normalizeLanguage } = require('./prompts');
const { loadVisibleWikiEntries, wikiRefVisible } = require('./overlay.service');
const { placeSources } = require('./wiki.service');
const { createTimeLeft } = require('./time-left');
const { vaultDirFor, syncVault, exportVaultZip, vaultSummary, forgetVault } = require('../vault/obsidian.service');
const { createVaultSearch } = require('../vault/search.service');

const isPdf = b => /\.pdf$/i.test(b.fileName);
const visible = (book, uid) => book && (!book.userId || book.userId === uid) && book.editionKind !== 'text-layer';

async function fingerprint(file, signal) {
    const h = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal })) h.update(chunk);
    return h.digest('hex');
}

async function fileMetadata(filePath) {
    if (!filePath) return { meta: null, mtimeMs: null };
    try {
        const st = await stat(filePath);
        return {
            meta: `${st.size}:${Math.trunc(st.mtimeMs)}:${Math.trunc(st.ctimeMs)}`,
            mtimeMs: st.mtimeMs
        };
    } catch {
        return { meta: null, mtimeMs: null };
    }
}

function computeWikiSig(entries) {
    if (!Array.isArray(entries) || !entries.length) return 'none';
    return sha256(JSON.stringify(entries.map(w => [
        w.wikiId || '',
        w.articleIndex ?? '',
        w.title || '',
        w.category || '',
        w.quote || w.excerpt || '',
        w.page ?? null
    ])));
}

function layerSignature(layer) {
    if (!layer) return 'none';
    return `${layer.id}:${layer.textLayer?.updatedAt || 0}:${layer.textLayer?.pages || 0}:${layer.textLayer?.pageQuality?.length || 0}`;
}

const VERSION_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const topicWordsKey = text => clean(String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' '));

const list = value => (Array.isArray(value) ? value : []);
function safeParseJson(value) {
    if (typeof value !== 'string' || !value) return null;
    try { return JSON.parse(value); } catch { return null; }
}

function normalizeCourse(value) {
    if (typeof value !== 'string') return '';
    return clean(value).slice(0, 80);
}

function makeVersionId(created, graphJson) {
    return `${created}-${sha256(graphJson).slice(0, 8)}`;
}

function buildVersionMeta(graph, state = null) {
    const docs = Array.isArray(graph?.documents) ? graph.documents : [];
    const conceptCount = docs.reduce((sum, doc) => sum + (Array.isArray(doc?.notes) ? doc.notes.filter(n => !n?.exercise).length : 0), 0);
    const linkCount = Array.isArray(graph?.links) ? graph.links.length : 0;
    return {
        provider: graph?.provider || state?.provider || 'gemini',
        model: graph?.model ?? state?.model ?? null,
        language: normalizeLanguage(graph?.language || state?.language),
        contextMode: graph?.contextMode || state?.contextMode || 'stateless',
        bookCount: docs.length,
        conceptCount,
        linkCount
    };
}

function sanitizeTopicIndex(graph) {
    if (!graph || typeof graph !== 'object') return graph;
    const docs = Array.isArray(graph.documents) ? graph.documents : [];
    const docById = new Map(docs.map(d => [d?.id, d]));
    if (Array.isArray(graph.topicIndex)) {
        const cleaned = graph.topicIndex
            .map(group => {
                if (!group || typeof group !== 'object') return null;
                const items = (Array.isArray(group.items) ? group.items : []).filter(item => {
                    if (typeof item?.title !== 'string' || !item.title.trim() || isStructuralHeading(item.title)) return false;
                    const doc = docById.get(item.bookId);
                    return !doc || doc.kind === 'nonfiction';
                });
                const books = [...new Set((Array.isArray(group.books) ? group.books : items.map(i => i.bookId))
                    .filter(id => {
                        const doc = docById.get(id);
                        return !doc || doc.kind === 'nonfiction';
                    }))];
                return items.length ? { ...group, books, items } : null;
            })
            .filter(Boolean);
        if (cleaned.length) graph.topicIndex = cleaned;
        else delete graph.topicIndex;
        return graph;
    }
    const built = buildTopicIndex(docs);
    if (built.length) graph.topicIndex = built;
    else delete graph.topicIndex;
    return graph;
}

function stripLegacyStudyData(graph) {
    if (!graph || typeof graph !== 'object') return graph;
    delete graph.paths;
    const docs = Array.isArray(graph.documents) ? graph.documents : [];
    const indexMaps = docs.map(doc => {
        const notes = Array.isArray(doc?.notes) ? doc.notes : [];
        if (!notes.some(n => n?.exercise)) return null;
        const map = new Map();
        const filtered = [];
        notes.forEach((note, oldIdx) => {
            if (note?.exercise) return;
            map.set(oldIdx, filtered.length);
            filtered.push(note);
        });
        doc.notes = filtered;
        if (Array.isArray(doc.links)) {
            doc.links = doc.links
                .filter(l => map.has(l?.from) && map.has(l?.to) && map.get(l.from) !== map.get(l.to))
                .map(l => ({ ...l, from: map.get(l.from), to: map.get(l.to) }));
        }
        return map;
    });
    const remapRef = ref => {
        if (!ref || ref.note == null) return ref;
        const map = indexMaps[ref.book];
        if (!map) return ref;
        return map.has(ref.note) ? { ...ref, note: map.get(ref.note) } : null;
    };
    if (indexMaps.some(Boolean)) {
        if (Array.isArray(graph.links)) {
            graph.links = graph.links
                .map(l => {
                    const from = remapRef(l?.from);
                    const to = remapRef(l?.to);
                    return from && to ? { ...l, from, to } : null;
                })
                .filter(Boolean);
        }
        if (Array.isArray(graph.themes)) {
            graph.themes = graph.themes
                .map(t => ({ ...t, refs: (Array.isArray(t?.refs) ? t.refs : []).map(remapRef).filter(Boolean) }))
                .filter(t => new Set(t.refs.map(r => r.book)).size >= 2);
        }
    }
    return graph;
}

// Legacy `full` list is still validated for book ownership so stale callers get 400 on unknown IDs,
// but study-note mode (`study: true` forcing `nonfiction`) has been removed from Wiki/Atlas.
function plan(books, uid, full = [], scopes) {
    const library = books.forUser(uid).filter(b => visible(b, uid));
    if (!library.length) throw httpError(400, t('server.noBooksYet'));
    if (!Array.isArray(full) || full.some(id => !library.some(b => b.id === id))) throw httpError(400, t('server.checkBooks'));
    const byBook = new Map();
    if (scopes !== undefined) {
        if (!Array.isArray(scopes) || scopes.length !== library.length) throw httpError(409, t('server.libraryChanged'));
        for (const s of scopes) {
            if (!['fiction', 'nonfiction', 'unknown'].includes(s?.kind) || byBook.has(s.id)) throw httpError(400, t('server.badType'));
            byBook.set(s.id, s);
        }
    }
    return library.map(book => {
        const pdf = isPdf(book);
        const scope = byBook.get(book.id);
        if (scopes && !scope) throw httpError(400, t('server.checkBooks'));
        const kind = scope?.kind;
        const page = scope?.page;
        if (scope && ((kind === 'nonfiction' && page != null) ||
            (page != null && (!Number.isSafeInteger(page) || page <= 0 ||
                (!pdf && (!Number.isSafeInteger(scope.sections) || scope.sections < 0 || scope.sections > page)))))) {
            throw httpError(400, t('server.checkKind'));
        }
        const course = kind === 'nonfiction' ? normalizeCourse(scope?.course) : '';
        return { id: book.id, title: book.title, pdf, study: false, boundary: null, ...(kind && { kind }), ...(course && { course }) };
    });
}

/** Runs at most `limit` model calls at once. The book with the most text left goes first, so one long
 *  book does not end up running alone at the end. After close() waiting calls fail and running ones finish. */
function createCallQueue(limit) {
    const waiting = [];
    let running = 0, closed = false;
    const stopped = () => httpError(409, t('server.stoppedByOther'));
    function next() {
        while (!closed && running < limit && waiting.length) {
            const at = waiting.reduce((best, item, i) => item.priority > waiting[best].priority ? i : best, 0);
            const [{ fn, resolve, reject }] = waiting.splice(at, 1);
            running++;
            Promise.resolve().then(fn).then(resolve, reject).finally(() => { running--; next(); });
        }
    }
    return {
        limit,
        add: (priority, fn) => new Promise((resolve, reject) => {
            if (closed) return reject(stopped());
            waiting.push({ priority, fn, resolve, reject });
            next();
        }),
        close() {
            closed = true;
            for (const { reject } of waiting.splice(0)) reject(stopped());
        }
    };
}

function createLibraryWiki({ db, books, pdfText, pdfPathFor, archivePathFor, textLayers, textLayerJobs, dataDir = null, vaultSearch = null, searchWeb, libraryShell = null }) {
    const model = createLibraryModel(db);
    const wikiModel = createWikiModel(db);
    const running = new Map();
    const vaultTasks = new Map();
    const vaultSnapshots = new Map();
    const activeVaultSearch = dataDir
        ? (vaultSearch || createVaultSearch({ sharedDbDir: path.join(path.resolve(dataDir), 'vaults', '.qmd-shared') }))
        : null;
    const ownsVaultSearch = !!dataDir && !vaultSearch;
    const userVaultDir = uid => (dataDir ? vaultDirFor(dataDir, uid) : null);

    const own = (uid, id) => {
        const book = books.get(id);
        if (!visible(book, uid)) throw httpError(404, t('server.bookGone'));
        return book;
    };
    const kindDigest = book => sha256(JSON.stringify([
        'kind-v2', book.title, book.fileName, book.addedAt, layerSignature(isPdf(book) && edition(book))
    ]));

    function savedTargets(uid) {
        const row = model.getMap(uid);
        return new Map((row && JSON.parse(row.state).targets || []).map(t => [t.id, t]));
    }

    function bookKinds(uid, versions = []) {
        const known = new Map();
        const previous = savedTargets(uid);
        for (const t of previous.values()) {
            if (t.kind && t.kind !== 'unknown' && books.get(t.id)?.title === t.title) known.set(t.id, t.kind);
        }
        for (const v of versions) {
            if (v.fromAtlas || !v.modular || !['fiction', 'nonfiction'].includes(v.kind)) continue;
            for (const id of v.memberBookIds || [v.bookId]) if (!known.has(id)) known.set(id, v.kind);
        }
        const result = [];
        for (const b of books.forUser(uid).filter(b => visible(b, uid))) {
            // Ownerless legacy records are visible in the shelf. Never submit
            // their contents or titles on behalf of a signed-in account.
            const manualOnly = !b.userId && uid !== 'local_user';
            const previousUnknown = previous.get(b.id)?.kind === 'unknown' && previous.get(b.id)?.title === b.title;
            const kind = known.get(b.id) || (manualOnly ? 'unknown' : JSON.parse(model.getNote(uid, b.id, kindDigest(b)) || 'null'))
                || (previousUnknown ? 'unknown' : null);
            if (kind) result.push({ id: b.id, kind, ...(manualOnly && { manualOnly: true }) });
        }
        return result;
    }

    async function catalogEvidence(book, signal) {
        const { id, title } = book;
        const toc = books.toc?.(id) || [];
        let headings = Array.isArray(toc) ? toc.map(entry => entry?.title).filter(h => typeof h === 'string' && h.trim()) : [];
        let metadata = {};
        try {
            const info = isPdf(book) && pdfText?.pageTextItems
                ? await pdfText.pageTextItems({ bookId: id, pdfPath: pdfPathFor(book), page: 0, includeMetadata: true })
                : (/\.epub$/i.test(book.fileName) && archivePathFor ? await archivePreview(archivePathFor(book), { signal }) : null);
            if (info) {
                metadata = info.metadata || {};
                if (!headings.length) headings = info.headings || [];
            }
        } catch {
            // Damaged or encrypted books can still have usable catalog entries.
            signal.throwIfAborted();
        }
        const fields = {};
        for (const key of ['title', 'author', 'subject', 'type', 'publisher', 'keywords']) {
            const value = metadata[key] || book[key];
            if (typeof value === 'string' && clean(value) && clean(value) !== title) fields[key] = clean(value).slice(0, 160);
        }
        const chapterTitles = headings.filter(h => typeof h === 'string' && h.trim()).slice(0, 6).map(h => clean(h).slice(0, 80));
        return { id, title, ...(Object.keys(fields).length ? { metadata: fields } : {}), ...(chapterTitles.length ? { headings: chapterTitles } : {}) };
    }

    async function classificationSample(book, signal) {
        // Read only the opening units. Unlike full map extraction this never queues OCR.
        const maxChars = 800, maxUnits = 4;
        try {
            if (isPdf(book)) {
                if (!pdfText?.pageTextItems) return '';
                const file = edition(book) || book;
                const pdfPath = pdfPathFor(file);
                let sample = '';
                for (let page = 1; page <= maxUnits && sample.length < maxChars; page++) {
                    signal.throwIfAborted();
                    const { pages, items } = await pdfText.pageTextItems({ bookId: file.id, pdfPath, page });
                    sample = clean(sample + ' ' + pdfSearchText(items)).slice(0, maxChars);
                    if (page >= pages) break;
                }
                return sample;
            }
            if (!archivePathFor) return '';
            const filePath = archivePathFor(book);
            if (!filePath) return '';
            if (/\.(epub|htmlz|zip)$/i.test(book.fileName)) {
                return await archivePreview(filePath, { signal, maxUnits, sampleChars: maxChars });
            }
            const file = await open(filePath, 'r');
            try {
                const { buffer, bytesRead } = await file.read({ length: 65536, buffer: Buffer.alloc(65536) });
                return clean(htmlText(buffer.toString('utf8', 0, bytesRead))).slice(0, maxChars);
            } finally { await file.close(); }
        } catch {
            signal.throwIfAborted();
            return '';
        }
    }

    async function classify(uid, versions, run, signal, { web = true, retry = [] } = {}) {
        const retryIds = new Set(retry);
        const known = bookKinds(uid, versions).filter(item => item.kind !== 'unknown' || !retryIds.has(item.id) || item.manualOnly);
        const ids = new Set(known.map(k => k.id));
        const missing = books.forUser(uid).filter(b => visible(b, uid) && !ids.has(b.id));
        for (let i = 0; i < missing.length; i += 40) {
            signal.throwIfAborted();
            const batch = [];
            for (const { id } of missing.slice(i, i + 40)) {
                signal.throwIfAborted();
                const book = own(uid, id);
                const digest = kindDigest(book);
                batch.push({ ...await catalogEvidence(book, signal), digest });
                signal.throwIfAborted();
            }
            const kinds = await classifyBooks(batch, run, {
                signal, web, searchWeb,
                readSample: item => classificationSample(own(uid, item.id), signal)
            });
            signal.throwIfAborted();
            batch.forEach((b, j) => {
                if (own(uid, b.id).title !== b.title) throw httpError(409, t('server.titleChanged'));
                model.saveNote(uid, b.id, b.digest, JSON.stringify(kinds[j]));
                known.push({ id: b.id, kind: kinds[j] });
            });
        }
        return known;
    }

    function buildUnifiedWikiRecord(doc, graph) {
        if (!doc || !Array.isArray(doc.wikiGroups) || !doc.wikiGroups.length) return null;
        const pdf = !!doc.pdf;
        const totalPages = Math.max(1, Number(doc.totalPages || doc.total || 1));
        const kind = doc.kind === 'nonfiction' ? 'nonfiction' : 'fiction';
        const sources = {};
        if (doc.sourcePositions) {
            for (const [sid, meta] of Object.entries(doc.sourcePositions)) {
                sources[sid] = {
                    bookId: doc.id,
                    pdf: false,
                    section: meta.section,
                    sectionStartChar: 0,
                    sectionLength: meta.length,
                    sectionRatio: 0,
                    startChar: meta.startChar,
                    totalChars: meta.totalChars,
                    totalPages,
                    ratio: meta.ratio,
                    page: Math.max(1, Math.min(totalPages, Math.ceil(meta.ratio * totalPages)))
                };
            }
        }
        for (const g of doc.wikiGroups) {
            for (const a of g.articles || []) {
                for (const p of a.paragraphs || []) {
                    if (p.source && p.pos && !sources[p.source]) sources[p.source] = p.pos;
                }
            }
        }
        return {
            modular: true,
            unified: true,
            fromAtlas: false,
            kind,
            language: normalizeLanguage(doc.language || graph?.language),
            seriesName: '',
            books: [{
                bookId: doc.id,
                title: doc.title,
                volume: null,
                pdf,
                totalPages,
                ...(doc.sourcePositions ? { totalSections: Object.keys(doc.sourcePositions).length } : {})
            }],
            sources,
            groups: doc.wikiGroups,
            ...(doc.remarks ? { remarks: doc.remarks } : {}),
            sampled: false,
            pages: doc.read || doc.total || 0,
            provider: graph?.provider || 'Gemini',
            model: graph?.model || null,
            created: graph?.created || Date.now(),
            boundary: {
                modular: true,
                unified: true,
                kind,
                language: normalizeLanguage(doc.language || graph?.language),
                bookCount: 1
            },
            volumes: []
        };
    }

    const earlierWikis = (uid, bookId) => wikiModel.listVersions(uid).filter(row => row.bookId === bookId && isEarlier(row.id))
        .map(({ id }) => ({ id, groups: JSON.stringify(safeParseJson(wikiModel.get(uid, bookId, id).data)?.groups) }));

    /** Puts `groups`, the wiki of a new reading, in the place of the one before, which stays among the saved wikis. */
    function keepReading(uid, bookId, groups) {
        const next = JSON.stringify(groups), row = wikiModel.get(uid, bookId, readingScope(bookId)), before = safeParseJson(row?.data);
        const earlier = earlierWikis(uid, bookId);
        // A reading that is taken up again leaves the list of the earlier ones.
        for (const { id, groups: old } of earlier) if (old === next) wikiModel.remove(uid, bookId, id);
        const held = JSON.stringify(before?.groups);
        if (!before?.groups?.length || held === next || earlier.some(({ groups: old }) => old === held)) return;
        let created = Number(before.created) || Date.now();
        while (wikiModel.get(uid, bookId, earlierScope(bookId, created))) created++;
        wikiModel.insert(uid, bookId, earlierScope(bookId, created), row.data);
    }

    /** `amended`: the same reading with corrections in it, no new one. */
    function syncAtlasDocsToWikis(uid, graph, { amended = false } = {}) {
        if (!graph || !Array.isArray(graph.documents)) return 0;
        let synced = 0;
        for (const doc of graph.documents) {
            if (!doc?.id || doc.duplicateOf) continue;
            const book = books.get(doc.id);
            if (!visible(book, uid)) continue;
            const legacyScopeId = 'atlas:' + doc.id;
            const unifiedScopeId = readingScope(doc.id);
            if (doc.reusedWiki) {
                wikiModel.remove(uid, doc.id, legacyScopeId);
                keepReading(uid, doc.id, null);
                wikiModel.remove(uid, doc.id, unifiedScopeId);
                continue;
            }
            const unifiedRecord = buildUnifiedWikiRecord(doc, graph);
            if (unifiedRecord) {
                wikiModel.remove(uid, doc.id, legacyScopeId);
                if (!amended) keepReading(uid, doc.id, unifiedRecord.groups);
                wikiModel.upsert(uid, doc.id, unifiedScopeId, JSON.stringify(unifiedRecord));
                synced++;
                continue;
            }
            // Legacy pre-v3 fallback when no dual-pass wikiGroups exist
            if (!Array.isArray(doc.notes) || !doc.notes.length) {
                wikiModel.remove(uid, doc.id, legacyScopeId);
                continue;
            }
            const wikiRecord = atlasDocToWiki(doc, graph);
            if (!wikiRecord) {
                wikiModel.remove(uid, doc.id, legacyScopeId);
                continue;
            }
            wikiModel.upsert(uid, doc.id, legacyScopeId, JSON.stringify(wikiRecord));
            synced++;
        }
        return synced;
    }

    function ensureAtlasWikisSynced(uid) {
        const row = model.getMap(uid);
        if (!row?.graph) return 0;
        let graph;
        try { graph = JSON.parse(row.graph); } catch { return 0; }
        if (!graph || graph.atlasWikisSynced || !Array.isArray(graph.documents)) return 0;
        const synced = syncAtlasDocsToWikis(uid, graph);
        graph.atlasWikisSynced = true;
        model.saveMapAndGraph(uid, row.state, JSON.stringify(graph));
        return synced;
    }

    function attachTopicWikiRefs(uid, graph) {
        if (!Array.isArray(graph?.topicIndex) || !graph.topicIndex.length) return;
        const ownedTargets = (Array.isArray(graph.documents) ? graph.documents : []).filter(d => visible(books.get(d?.id), uid));
        if (!ownedTargets.length) return;
        const allWikis = loadVisibleWikiEntries({ db, books, uid, targets: ownedTargets, includeAll: true, includeUnified: true });
        if (!allWikis.length) return;
        const lookup = new Map();
        for (const w of allWikis) {
            const wk = topicWordsKey(w.title);
            if (!wk) continue;
            for (const bid of (w.bookIds || [w.bookId])) {
                if (bid && !lookup.has(`${bid}:${wk}`)) lookup.set(`${bid}:${wk}`, w);
            }
        }
        for (const group of graph.topicIndex) {
            for (const item of (Array.isArray(group?.items) ? group.items : [])) {
                if (!item?.bookId) continue;
                const primaryKey = topicWordsKey(item.wikiArticle || item.title);
                const fallbackKey = topicWordsKey(item.title);
                const match = (primaryKey ? lookup.get(`${item.bookId}:${primaryKey}`) : null)
                    || (fallbackKey ? lookup.get(`${item.bookId}:${fallbackKey}`) : null);
                if (match?.wikiId) {
                    item.wikiRef = {
                        bookId: match.wikiOwnerBookId || match.bookId,
                        versionId: match.wikiId,
                        articleIndex: match.articleIndex ?? 0,
                        articleTitle: match.title
                    };
                } else {
                    delete item.wikiRef;
                }
            }
        }
    }

    /** An earlier map leads to the wikis of its own reading: `wikiId` names the one of a book that has been read anew since. */
    function linkEarlierWikis(uid, graph) {
        const own = new Map();
        for (const doc of list(graph.documents)) {
            if (!doc?.wikiGroups?.length) continue;
            const groups = JSON.stringify(doc.wikiGroups), wiki = earlierWikis(uid, doc.id).find(kept => kept.groups === groups);
            if (!wiki) continue;
            doc.wikiId = wiki.id;
            own.set(doc.id, new Map(doc.wikiGroups.flatMap(group => list(group.articles)).map(({ title }, articleIndex) =>
                [topicWordsKey(title), { bookId: doc.id, versionId: wiki.id, articleIndex, articleTitle: title }]).reverse()));
        }
        for (const item of list(graph.topicIndex).flatMap(group => list(group?.items))) {
            if (!own.has(item?.bookId)) continue;
            const entries = own.get(item.bookId), ref = entries.get(topicWordsKey(item.wikiArticle || item.title)) || entries.get(topicWordsKey(item.title));
            if (ref) item.wikiRef = ref; else delete item.wikiRef;
        }
    }

    function seedCurrentVersion(uid) {
        const row = model.getMap(uid);
        if (!row?.graph) return null;
        const graph = safeParseJson(row.graph);
        if (!graph || typeof graph !== 'object') return null;
        const existing = model.listVersions(uid);
        const hasCreated = Number.isFinite(Number(graph.created)) && Number(graph.created) > 0;
        if (hasCreated && existing.some(v => v.created === Number(graph.created))) return null;
        if (!hasCreated && existing.length > 0) return null;
        const created = hasCreated ? Number(graph.created) : Date.now();
        const state = safeParseJson(row.state);
        const id = makeVersionId(created, row.graph);
        const meta = buildVersionMeta(graph, state);
        model.saveVersion(uid, { id, created, metaJson: JSON.stringify(meta), graphJson: row.graph });
        return id;
    }

    function formatVersionRow(row, idx, currentGraph) {
        const meta = safeParseJson(row.meta) || {};
        const isCurrent = currentGraph
            ? (Number(currentGraph.created) > 0 ? row.created === Number(currentGraph.created) : idx === 0)
            : false;
        return {
            id: row.id,
            created: row.created,
            provider: meta.provider || 'gemini',
            model: meta.model ?? null,
            language: normalizeLanguage(meta.language),
            contextMode: meta.contextMode || 'stateless',
            bookCount: Number(meta.bookCount) || 0,
            conceptCount: Number(meta.conceptCount) || 0,
            linkCount: Number(meta.linkCount) || 0,
            isCurrent
        };
    }

    function listVersions(uid) {
        seedCurrentVersion(uid);
        const currentRow = model.getMap(uid);
        const currentGraph = safeParseJson(currentRow?.graph);
        return model.listVersions(uid).map((row, idx) => formatVersionRow(row, idx, currentGraph));
    }

    function getVersion(uid, versionId) {
        if (typeof versionId !== 'string' || !VERSION_ID_RE.test(versionId)) {
            throw httpError(400, t('server.badMapVersion'));
        }
        seedCurrentVersion(uid);
        const row = model.getVersion(uid, versionId);
        if (!row) throw httpError(404, t('server.noMapRecord'));
        const meta = safeParseJson(row.meta) || {};
        const graph = safeParseJson(row.graph);
        if (!graph || typeof graph !== 'object') throw httpError(404, t('server.noMapRecord'));
        const docs = Array.isArray(graph.documents) ? graph.documents : [];
        if (docs.some(d => { const b = books.get(d?.id); return b && !visible(b, uid); })) {
            throw httpError(404, t('server.noMapRecord'));
        }
        stripLegacyStudyData(graph);
        sanitizeTopicIndex(graph);
        attachTopicWikiRefs(uid, graph);
        linkEarlierWikis(uid, graph);
        const ownedTargets = docs.filter(d => visible(books.get(d?.id), uid));
        const entries = loadVisibleWikiEntries({ db, books, uid, targets: ownedTargets, includeAll: true });
        const refVisible = wikiRefVisible(entries);
        graph.links = (graph.links || []).filter(link => refVisible(link.from) && refVisible(link.to));
        for (const doc of docs) delete doc.wikiEntries;
        return {
            id: row.id,
            created: row.created,
            provider: meta.provider || graph.provider || 'gemini',
            model: meta.model ?? graph.model ?? null,
            language: normalizeLanguage(meta.language || graph.language),
            contextMode: meta.contextMode || graph.contextMode || 'stateless',
            graph,
            wikiEntries: entries
        };
    }

    function deleteVersion(uid, versionId) {
        if (typeof versionId !== 'string' || !VERSION_ID_RE.test(versionId)) {
            throw httpError(400, t('server.badMapVersion'));
        }
        seedCurrentVersion(uid);
        const target = model.getVersion(uid, versionId);
        if (!target) throw httpError(404, t('server.noMapRecord'));
        const currentRow = model.getMap(uid);
        const currentGraph = safeParseJson(currentRow?.graph);
        const currentState = safeParseJson(currentRow?.state);
        const allBefore = model.listVersions(uid);
        const isCurrent = currentGraph
            ? (Number(currentGraph.created) > 0
                ? target.created === Number(currentGraph.created)
                : allBefore[0]?.id === versionId)
            : false;
        if (isCurrent && running.has(uid)) {
            throw httpError(409, t('server.mapInUse'));
        }
        model.deleteVersion(uid, versionId);
        if (isCurrent) {
            const remaining = model.listVersions(uid);
            if (remaining.length) {
                const newest = model.getVersion(uid, remaining[0].id);
                const newestMeta = safeParseJson(newest?.meta) || {};
                const nextState = {
                    ...(currentState || {}),
                    provider: newestMeta.provider || currentState?.provider || 'gemini',
                    model: newestMeta.model ?? currentState?.model ?? null,
                    language: normalizeLanguage(newestMeta.language || currentState?.language),
                    contextMode: newestMeta.contextMode || currentState?.contextMode || 'stateless'
                };
                model.saveMapAndGraph(uid, JSON.stringify(nextState), newest.graph);
                // The wikis of the books go back together with it.
                syncAtlasDocsToWikis(uid, safeParseJson(newest.graph));
            } else {
                model.deleteMap(uid);
            }
        }
        return listVersions(uid);
    }

    function forget(uid, { purgeVault = false } = {}) {
        running.get(uid)?.controller?.abort();
        model.forget(uid);
        const vDir = userVaultDir(uid);
        if (!vDir) return Promise.resolve();
        if (purgeVault) return queueVault(uid, () => removeVault(uid, vDir));
        return syncUserVault(uid, 'map-deleted');
    }

    /** A job's state for the reader: its texts in the language of the request. */
    const inWords = (state, timeLeft) => ({
        ...state,
        ...(timeLeft ? { timeLeft: timeLeft.left() } : {}),
        ...(state.message ? { message: worded(state.message).trim() } : {}),
        ...(state.progress ? { progress: { ...state.progress, stage: worded(state.progress.stage) } } : {})
    });

    function status(uid, entries) {
        const row = model.getMap(uid);
        if (!row) return { state: null, graph: null };
        const state = JSON.parse(row.state);
        let graph = JSON.parse(row.graph);
        state.provider ??= 'gemini';
        if (graph) graph.provider ??= 'gemini';
        if (graph && !graph.documents.every(d => visible(books.get(d.id), uid))) graph = null;
        if (graph && entries) {
            const refVisible = wikiRefVisible(entries);
            graph.links = (graph.links || []).filter(link => refVisible(link.from) && refVisible(link.to));
            for (const doc of graph.documents) delete doc.wikiEntries;
        }
        if (graph) {
            stripLegacyStudyData(graph);
            sanitizeTopicIndex(graph);
            attachTopicWikiRefs(uid, graph);
        }
        for (const doc of graph?.documents || []) {
            if (!doc.pdf) continue;
            const quality = edition(books.get(doc.id))?.textLayer;
            if (!quality || quality.updatedAt > graph.created) continue;
            doc.uncertain = (quality.pageQuality || [])
                .filter(p => p.page <= doc.total && p.unverifiedWords > 0)
                .map(p => ({ page: p.page, words: p.unverifiedWords }));
        }
        if (state.status === 'running' && !running.has(uid)) {
            state.status = 'paused';
            state.message = textKey('server.mapRestarted');
        }
        return { state: inWords(state, state.status === 'running' ? running.get(uid)?.timeLeft : null), graph };
    }

    function edition(book) {
        const e = textLayers?.editionOf?.(book);
        return e && e.userId === book.userId && e.editionOf === book.id ? e : null;
    }

    async function pdfSources(uid, book, boundary, signal, report, timeLeft) {
        const pending = () => textLayerJobs.status(book.id).find(j => ['processing', 'pending'].includes(j.status));
        const waitForOcr = id => timeLeft.ocr(async () => {
            for (;;) {
                signal.throwIfAborted();
                const job = textLayerJobs.status(book.id).find(j => j.id === id);
                if (job?.status === 'completed') return;
                if (!job || !['processing', 'pending'].includes(job.status)) throw httpError(422, t('server.textStopped'));
                report(job.status === 'pending' ? textKey('server.stageOcrQueue') : textKey('server.stagePdfText'), {
                    part: job.progress?.done || 0, parts: job.progress?.total || job.pages.length
                });
                await wait(3000, undefined, { signal });
            }
        });
        for (let job; (job = pending());) await waitForOcr(job.id);
        const readPages = async file => {
            const pages = [];
            await pdfText.eachPageText({
                bookId: file.id,
                pdfPath: pdfPathFor(file),
                signal,
                onPage: async (page, count, read) => {
                    if (boundary !== null && boundary > count) throw httpError(400, t('server.maxPages', { title: book.title, count }));
                    if (boundary !== null && page > boundary) return;
                    pages.push({ id: 'P' + page, text: clean(pdfSearchText(await read())) });
                }
            });
            signal.throwIfAborted();
            return pages;
        };
        const layer = edition(book);
        let pages = await readPages(layer || book);
        const done = new Set(layer?.textLayer?.pageQuality?.map(p => p.page));
        const scanned = pages.some((p, i) => p.text && !done.has(i + 1)) &&
            (await pdfText.describePdf({ bookId: book.id, pdfPath: pdfPathFor(book) })).textLayer === 'scanned';
        const missing = pages.flatMap((p, i) => (scanned || !p.text) && !done.has(i + 1) ? [i + 1] : []);
        if (missing.length) {
            report(textKey('server.stageOcrMissing'), { parts: missing.length });
            const { job } = await textLayers.request(own(uid, book.id), { tier: 'mid', language: 'auto', pages: missing });
            if (job) await waitForOcr(job.id);
            const file = edition(own(uid, book.id));
            if (!file) throw httpError(422, t('server.noTextPdf'));
            pages = await readPages(file);
        }
        return pages;
    }

    async function bookSources(uid, book, target, signal, update, timeLeft) {
        const { pdf, boundary } = target;
        if (pdf) return pdfSources(uid, book, boundary, signal, update, timeLeft);
        const file = archivePathFor(book);
        if (!file) throw httpError(422, t('server.bookFileClosed'));
        const chapters = boundary === 0 ? [] : /\.(epub|htmlz|zip)$/i.test(book.fileName)
            ? await archiveTexts(file, /\.epub$/i.test(book.fileName), boundary ?? Infinity)
            : [htmlText(await readFile(file, { encoding: 'utf8', signal }))];
        return chapters.map((text, i) => ({ id: 'C' + (i + 1), text: clean(text) }));
    }

    async function build(uid, state, run, signal, report, adaptiveState, timeLeft, concurrency = 1) {
        signal.throwIfAborted();
        const { targets, fullRebuild } = state;
        const language = normalizeLanguage(state.language);
        const currentChunkLimit = () => Number.isFinite(state.chunkLimit) && state.chunkLimit > 0
            ? Math.floor(state.chunkLimit)
            : chunkLimitForModelLimits({ contextWindow: state.contextWindow, maxTokens: state.maxTokens });
        const rawRow = model.getMap(uid);
        const savedGraph = safeParseJson(rawRow?.graph);
        const prevGraph = !fullRebuild && Array.isArray(savedGraph?.documents) ? savedGraph : null;
        const prevDocById = new Map((prevGraph?.documents || []).map(d => [d.id, d]));

        const savedWikiEntries = loadVisibleWikiEntries({ db, books, uid, targets, includeAll: true });
        const entriesByBook = new Map();
        for (const entry of savedWikiEntries) {
            for (const bid of entry.bookIds) {
                if (!entriesByBook.has(bid)) entriesByBook.set(bid, []);
                entriesByBook.get(bid).push(entry);
            }
        }

        const documents = [], identical = new Map();
        const fileMetaById = new Map();
        const files = new Map();
        for (const item of targets) {
            signal.throwIfAborted();
            const book = own(uid, item.id);
            const filePath = item.pdf ? pdfPathFor(book) : (archivePathFor ? archivePathFor(book) : null);
            const fmeta = await fileMetadata(filePath);
            signal.throwIfAborted();
            fileMetaById.set(item.id, fmeta);
            if (!item.pdf) continue;
            const prev = prevDocById.get(item.id);
            const fingerprintId = (prev?.fileMeta && fmeta.meta && prev.fileMeta === fmeta.meta && prev.fileSha256)
                ? prev.fileSha256
                : await fingerprint(filePath, signal);
            const existing = files.get(fingerprintId);
            if (!existing || (edition(book)?.textLayer.pages || 0) > (edition(existing)?.textLayer.pages || 0)) {
                files.set(fingerprintId, book);
            }
            identical.set(item.id, fingerprintId);
        }

        const firstByContent = new Map();
        const duplicateOf = new Map();
        for (const target of targets) {
            if (!target.pdf) continue;
            const key = identical.get(target.id) + '/' + target.boundary;
            if (firstByContent.has(key)) duplicateOf.set(target.id, firstByContent.get(key));
            else firstByContent.set(key, target.id);
        }
        const calls = createCallQueue(concurrency);
        const inspected = new Map(), weavers = new Map(), weaving = [];
        const inCall = new Map();
        let finishedBooks = 0;
        const contentChangedIds = new Set();
        const wikiChangedIds = new Set();
        let reusedBooks = 0, reviewedBooks = 0, wikiUpdatedBooks = 0;

        // Volumes of one series are read in order, the stretches of a volume side by side:
        // `earlier` holds the volumes already read, `later` counts the ones still waiting.
        async function inspect(target, { same = null, earlier = [], later = 0 } = {}) {
            signal.throwIfAborted();
            const book = own(uid, target.id);
            const { id, boundary, pdf } = target;
            const step = { stage: '' };
            const update = (stage, extra) => {
                Object.assign(step, { stage, part: undefined, parts: undefined }, extra);
                if (extra?.processed) timeLeft.read(id, extra.processed);
                report({
                    stage, current: id, completed: finishedBooks, ...extra,
                    ...(inCall.size > 1 ? { active: [...inCall].map(([bookId, { step: s }]) => ({ id: bookId, part: s.part, parts: s.parts, joining: s.joining })) } : {})
                });
            };
            const sourceBook = pdf ? own(uid, files.get(identical.get(id)).id) : book;
            const preLayer = pdf ? edition(sourceBook) : null;
            const hasPendingOcr = pdf && !!textLayerJobs.status(sourceBook.id).find(j => ['processing', 'pending'].includes(j.status));
            const fmeta = fileMetaById.get(id) || { meta: null, mtimeMs: null };
            const bookWikis = entriesByBook.get(id) || [];
            const hasDedicatedWiki = bookWikis.some(w => w.complete);
            const contentSigFor = layer => sha256(JSON.stringify({
                schema: PROMPT_SCHEMA_VERSION,
                language,
                id,
                title: target.title,
                pdf,
                boundary,
                kind: target.kind === 'nonfiction' ? 'nonfiction' : 'other',
                course: target.course || '',
                reusedWiki: hasDedicatedWiki,
                duplicateOf: same?.id || null,
                fileMeta: fmeta.meta,
                sha256: pdf ? identical.get(id) : null,
                layerSig: layerSignature(layer)
            }));
            const preContentSig = contentSigFor(preLayer);
            const wikiSig = computeWikiSig(bookWikis);
            const prevDoc = prevDocById.get(id);

            const matchesModern = !!(prevDoc?.contentSig && prevDoc.contentSig === preContentSig);
            const matchesLegacy = !!(prevDoc && !prevDoc.contentSig && prevGraph?.created
                && !hasDedicatedWiki
                && prevDoc.id === id && prevDoc.title === target.title && prevDoc.pdf === pdf
                && prevDoc.boundary === boundary
                && (prevDoc.duplicateOf || null) === (same?.id || null)
                && (fmeta.mtimeMs == null || fmeta.mtimeMs <= prevGraph.created)
                && !(preLayer?.textLayer?.updatedAt > prevGraph.created));
            const sameChanged = !!(same && contentChangedIds.has(same.id));

            if ((matchesModern || matchesLegacy) && (!hasPendingOcr || hasDedicatedWiki) && !sameChanged) {
                const prevWikiSig = prevDoc.wikiSig ?? computeWikiSig(prevDoc.wikiEntries || []);
                const wikiChanged = prevWikiSig !== wikiSig;
                const doc = {
                    ...prevDoc,
                    ...target,
                    contentSig: preContentSig,
                    wikiSig,
                    ...(fmeta.meta ? { fileMeta: fmeta.meta } : {}),
                    ...(pdf ? { fileSha256: identical.get(id) } : {})
                };
                if (same) doc.duplicateOf = same.id;
                else delete doc.duplicateOf;
                if (target.course) doc.course = target.course;
                else delete doc.course;
                if (bookWikis.length) doc.wikiEntries = bookWikis;
                else delete doc.wikiEntries;
                if (wikiChanged) {
                    wikiChangedIds.add(id);
                    wikiUpdatedBooks++;
                } else {
                    reusedBooks++;
                }
                return doc;
            }

            update(textKey('server.stageCheck'));
            if (same) {
                const doc = {
                    ...same,
                    ...target,
                    duplicateOf: same.id,
                    contentSig: preContentSig,
                    wikiSig,
                    ...(fmeta.meta ? { fileMeta: fmeta.meta } : {}),
                    ...(pdf ? { fileSha256: identical.get(id) } : {})
                };
                if (bookWikis.length) doc.wikiEntries = bookWikis;
                else delete doc.wikiEntries;
                contentChangedIds.add(id);
                return doc;
            }
            if (hasDedicatedWiki) {
                update(textKey('server.stageSavedWiki'));
                const doc = {
                    ...target,
                    notes: [],
                    parts: 0,
                    processed: 0,
                    total: 0,
                    read: 0,
                    blank: [],
                    reusedWiki: true,
                    wikiId: bookWikis[0]?.wikiId || null,
                    contentSig: preContentSig,
                    wikiSig,
                    ...(fmeta.meta ? { fileMeta: fmeta.meta } : {}),
                    ...(pdf ? { fileSha256: identical.get(id) } : {}),
                    wikiEntries: bookWikis
                };
                wikiChangedIds.add(id);
                wikiUpdatedBooks++;
                return doc;
            }
            const pages = await bookSources(uid, sourceBook, target, signal, update, timeLeft);
            const { sources: placed, totalChars, totalPages } = placeSources(pages, { bookId: id, pdf });
            timeLeft.size(id, totalChars, true);
            const sourcePositions = pdf ? undefined : Object.fromEntries(placed.map(({ id: unit, text, meta }) => [unit, {
                section: meta.section, startChar: meta.startChar, length: text.length, totalChars, ratio: meta.ratio
            }]));
            const sources = placed.filter(s => s.text);
            const evidence = sources.filter(s => s.text.length >= 6);
            const reviewedModels = new Set();
            const activeStamp = () => (state.provider || 'gemini') + (state.model ? ':' + state.model : '');
            const cached = async (promptHash, compute) => {
                const legacyModel = state.provider === 'gemini' ? state.model : state.provider + ':' + state.model;
                const legacyDigest = sha256(legacyModel + ':' + promptHash);
                const row = model.getNote(uid, id, promptHash) || model.getNote(uid, id, legacyDigest);
                if (row) {
                    const parsed = JSON.parse(row);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed._meta?.reviewedBy) {
                        reviewedModels.add(parsed._meta.reviewedBy);
                        return parsed.data;
                    }
                    return parsed;
                }
                const stamp = activeStamp();
                const result = await compute();
                timeLeft.answered(id, promptHash);
                own(uid, id);
                reviewedModels.add(stamp);
                // Saved before the stop is looked at: an answer that has arrived is paid for.
                model.saveNote(uid, id, promptHash, JSON.stringify({ data: result, _meta: { reviewedBy: stamp } }));
                signal.throwIfAborted();
                return result;
            };
            const queuedRun = (prompt, meta) => calls.add(totalChars * (later + 1) - (step.processed || 0), async () => {
                signal.throwIfAborted();
                inCall.set(id, { step, open: (inCall.get(id)?.open || 0) + 1 });
                update(step.stage, { part: step.part, parts: step.parts, processed: step.processed });
                // Only the reading of a stretch brings its book forward, not the links between its cards.
                const ended = timeLeft.call(meta?.key, meta?.bookSources ? meta.sources.reduce((n, s) => n + s.text.length, 0) : 0);
                try { return await run(prompt, { ...meta, bookId: id, shell: libraryShell?.forBook(uid, id) }); }
                finally {
                    ended();
                    if (!--inCall.get(id).open) inCall.delete(id);
                }
            });
            const result = await review({
                title: target.title,
                sources: evidence.length ? sources : [],
                language,
                kind: target.kind || 'unknown',
                course: target.course || '',
                earlierVolumes: earlierVolumes(earlier),
                parallel: calls.limit,
                run: queuedRun,
                cached,
                report: update,
                signal,
                getChunkLimit: currentChunkLimit,
                adaptiveState
            });
            const finalLayer = pdf ? edition(own(uid, sourceBook.id)) : null;
            const doc = {
                ...target,
                ...result,
                language,
                total: pages.length,
                read: result.parts ? sources.length : 0,
                blank: pages.filter(s => !s.text).map(s => s.id),
                totalPages,
                ...(sourcePositions ? { sourcePositions } : {}),
                contentSig: contentSigFor(finalLayer),
                wikiSig,
                ...(reviewedModels.size ? { reviewedBy: [...reviewedModels] } : {}),
                ...(fmeta.meta ? { fileMeta: fmeta.meta } : {}),
                ...(pdf ? { fileSha256: identical.get(id) } : {}),
                ...(bookWikis.length ? { wikiEntries: bookWikis } : {})
            };
            contentChangedIds.add(id);
            reviewedBooks++;
            weavers.set(id, () => {
                // It runs beside the next volume, so the progress line must not show the book as still being read.
                Object.assign(step, { stage: textKey('server.stageLinks'), part: undefined, parts: undefined, joining: true });
                return weave(doc, { language, run: queuedRun, cached });
            });
            return doc;
        }
        const finish = (target, doc) => { finishedBooks++; timeLeft.finished(target.id); inspected.set(target.id, doc); };
        const knownSeries = (savedGraph?.series || []).map(({ name, books: members }) => ({
            name, books: (members || []).map(({ book, bookId, order }) => ({ bookId: bookId || savedGraph.documents?.[book]?.id, order }))
        }));
        const units = readingUnits(targets.filter(target => !duplicateOf.has(target.id)), knownSeries);
        // A book that is already in the map or has a wiki of its own is most likely taken over as it is.
        timeLeft.plan(units.flat().map(({ target }) => target.id)
            .filter(id => !prevDocById.has(id) && !entriesByBook.get(id)?.some(w => w.complete)),
        1 + units.filter(unit => unit.length > 1).length);
        void libraryShell?.sizes?.(uid).then(sizes => { for (const [id, chars] of sizes) timeLeft.size(id, chars); }).catch(() => {});
        await mapWindow(units, calls.limit === 1 ? 1 : calls.limit * 3, async unit => {
            const volumes = [];
            for (const { target, order } of unit) {
                const earlier = volumes.filter(volume => volume.order < order).map(({ doc }) => doc);
                const doc = await inspect(target, { earlier, later: unit.length - volumes.length - 1 });
                finish(target, doc);
                volumes.push({ order, doc });
                // The next volume needs the cards only, so it does not wait for the links between them.
                const woven = weavers.get(target.id)?.().then(result => inspected.set(target.id, result));
                woven?.catch(() => {});
                weaving.push(woven);
            }
        }, () => calls.close()).finally(() => Promise.allSettled(weaving));
        await Promise.all(weaving);
        for (const target of targets) {
            if (duplicateOf.has(target.id)) finish(target, await inspect(target, { same: inspected.get(duplicateOf.get(target.id)) }));
        }
        documents.push(...targets.map(target => inspected.get(target.id)));

        const vDir = prevGraph && (contentChangedIds.size || wikiChangedIds.size)
            ? await syncUserVault(uid).catch(() => null) : null;
        let vaultCandidates = null;
        if (vDir) {
            const changedRequests = documents
                .filter(doc => contentChangedIds.has(doc.id) || wikiChangedIds.has(doc.id))
                .map(doc => ({
                    bookId: doc.id,
                    title: doc.title,
                    concepts: [...(doc.notes || []), ...(doc.wikiEntries || [])]
                }));
            vaultCandidates = typeof activeVaultSearch.findRelatedForBooks === 'function'
                ? await activeVaultSearch.findRelatedForBooks(vDir, changedRequests, { limit: 12, signal })
                : new Map();
            if (!vaultCandidates.size && typeof activeVaultSearch.findRelatedForBooks !== 'function') {
                for (const req of changedRequests) {
                    const rel = await activeVaultSearch.findRelatedForBook(vDir, {
                        title: req.title,
                        concepts: req.concepts,
                        excludeBookId: req.bookId,
                        limit: 12,
                        signal
                    });
                    if (rel?.candidates?.length) vaultCandidates.set(req.bookId, rel.candidates);
                }
            }
        }

        report({ stage: textKey(prevGraph ? 'server.stageIncremental' : 'server.stageAcross'), completed: documents.length });
        const synthBooks = documents.map(d => ({ id: d.id, title: d.title }));
        const synthSourceCache = new Map();
        const synthLoadBookSources = async bookId => {
            const doc = documents.find(d => d.id === bookId);
            if (!doc) throw httpError(404, t('server.notInWorkspace'));
            const owned = own(uid, bookId);
            if (!synthSourceCache.has(bookId)) {
                const update = (stage, extra) => report({ stage, current: bookId, completed: documents.length, ...extra });
                synthSourceCache.set(bookId, bookSources(uid, owned, doc, signal, update, timeLeft));
            }
            return synthSourceCache.get(bookId);
        };
        const synthRun = (prompt, meta = {}) => run(prompt, {
            ...meta,
            books: synthBooks,
            loadBookSources: synthLoadBookSources,
            // A handful of calls that see the whole library at once; what they miss, nothing finds later.
            thinking: 'high'
        });
        const synth = await synthesizeIncremental({
            prevGraph,
            documents,
            contentChangedIds,
            wikiChangedIds,
            vaultCandidates,
            language,
            loadSources: doc => {
                const update = (stage, extra) => report({ stage, current: doc.id, completed: documents.length, ...extra });
                update(textKey('server.stageEditions'));
                return bookSources(uid, own(uid, doc.id), doc, signal, update, timeLeft);
            },
            seriesLimit: seriesLimitFor(state.contextWindow),
            reportSeries: ({ part, parts }) => report({
                stage: textKey('server.stageSeries'), completed: documents.length, ...(parts > 1 ? { part, parts } : {})
            }),
            run: synthRun
        });
        signal.throwIfAborted();
        for (const doc of documents) own(uid, doc.id);
        const graphLinks = [...synth.links];
        for (const [i, doc] of documents.entries()) {
            if (!doc.duplicateOf) continue;
            const j = documents.findIndex(d => d.id === doc.duplicateOf);
            if (j < 0) continue;
            for (let k = graphLinks.length - 1; k >= 0; k--) {
                const l = graphLinks[k];
                if ([l.from.book, l.to.book].includes(i) && [l.from.book, l.to.book].includes(j)) graphLinks.splice(k, 1);
            }
            graphLinks.push({ from: { book: j }, to: { book: i }, why: withLocale(state.language === 'English' ? 'en' : 'tr', () => t('server.samePdfTwice')) });
        }

        const curIds = new Set(documents.map(d => d.id));
        const removedBooks = (prevGraph?.documents || []).filter(d => !curIds.has(d.id)).length;
        const updateStats = {
            mode: synth.mode || 'full',
            reusedBooks,
            reviewedBooks,
            wikiUpdatedBooks,
            removedBooks,
            synthesisCalls: synth.synthesisCalls ?? 0,
            ...(synth.seriesMissing ? { seriesMissing: synth.seriesMissing } : {})
        };
        const isPureNoop = synth.mode === 'noop' && !!prevGraph
            && prevGraph.provider === state.provider
            && prevGraph.model === state.model
            && prevGraph.language === language
            && (prevGraph.contextMode || 'stateless') === state.contextMode;
        const created = isPureNoop && Number(prevGraph.created) > 0
            ? Number(prevGraph.created)
            : Math.max(Date.now(), (prevGraph?.created || 0) + 1);
        if (synth.mode === 'full' || synth.coursesProvided) {
            const autoByBookIdx = new Map();
            for (const c of (synth.courses || [])) {
                for (const idx of (c.books || [])) autoByBookIdx.set(idx, c.title);
            }
            documents.forEach((doc, idx) => {
                if (doc.kind !== 'nonfiction' || doc.course) {
                    delete doc.autoCourse;
                    return;
                }
                const auto = autoByBookIdx.get(idx);
                if (auto) doc.autoCourse = auto;
                else if (synth.mode === 'full') delete doc.autoCourse;
            });
        }
        const topicIndex = buildTopicIndex(documents);
        return {
            groups: synth.groups,
            ...(synth.maps?.length ? { maps: synth.maps } : {}),
            ...(synth.themes?.length ? { themes: synth.themes } : {}),
            ...(synth.series?.length ? { series: synth.series } : {}),
            ...(topicIndex.length ? { topicIndex } : {}),
            links: graphLinks,
            editionPairs: synth.editionPairs,
            documents,
            language,
            contextMode: state.contextMode,
            provider: state.provider,
            engine: state.engine,
            model: state.model,
            created,
            atlasWikisSynced: true,
            updateStats
        };
    }

    function start(uid, { full, scopes, language = DEFAULT_LANGUAGE, contextMode = 'stateless', provider = 'gemini', engine = 'pi', model: modelName, run, controller, fullRebuild = false, contextWindow = null, maxTokens = null, chunkLimit = null, concurrency = 1 }) {
        if (running.has(uid)) throw httpError(409, t('server.libraryRunning'));
        const targets = plan(books, uid, full, scopes);
        const normalizedContextMode = contextMode === 'auto-compact' ? 'auto-compact' : 'stateless';
        const state = {
            targets,
            language: normalizeLanguage(language),
            contextMode: normalizedContextMode,
            provider,
            engine,
            model: modelName,
            fullRebuild: !!fullRebuild,
            ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow: Math.floor(contextWindow) } : {}),
            ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens: Math.floor(maxTokens) } : {}),
            ...(Number.isFinite(chunkLimit) && chunkLimit > 0 ? { chunkLimit: Math.floor(chunkLimit) } : {}),
            started: Date.now(),
            status: 'running',
            calls: 0,
            progress: { stage: textKey('server.stagePreparing'), completed: 0 }
        };
        const initialLimit = Number.isFinite(state.chunkLimit) && state.chunkLimit > 0
            ? Math.floor(state.chunkLimit)
            : chunkLimitForModelLimits({ contextWindow: state.contextWindow, maxTokens: state.maxTokens });
        const adaptiveState = { limit: initialLimit }, timeLeft = createTimeLeft();
        const write = () => model.saveState(uid, JSON.stringify(state));
        write();
        running.set(uid, { controller, state, write, adaptiveState, timeLeft });
        const { signal } = controller;
        const report = progress => {
            signal.throwIfAborted();
            state.progress = progress;
            write();
        };
        const ask = async (prompt, meta) => {
            signal.throwIfAborted();
            state.calls++;
            write();
            return run(prompt, meta);
        };
        const task = build(uid, state, ask, signal, report, adaptiveState, timeLeft, concurrency).then(graph => {
            signal.throwIfAborted();
            state.status = 'ready';
            state.progress = { stage: textKey('server.stageReady'), completed: targets.length };
            const u = graph.updateStats, counted = (key, count) => textKey('server.' + key, { count });
            const kept = counted('booksKept', u?.reusedBooks), removed = counted('booksRemoved', u?.removedBooks);
            if (u?.mode === 'noop') {
                state.message = textKey('server.mapCurrent', { parts: [kept] });
            } else if (u?.mode === 'prune') {
                state.message = textKey('server.mapPruned', { parts: [removed, kept] });
            } else if (u?.mode === 'incremental') {
                const parts = [];
                if (u.reusedBooks) parts.push(kept);
                if (u.reviewedBooks) parts.push(counted('booksReviewed', u.reviewedBooks));
                if (u.wikiUpdatedBooks) parts.push(counted('booksRewikied', u.wikiUpdatedBooks));
                if (u.removedBooks) parts.push(removed);
                state.message = textKey('server.mapIncremental', { parts, calls: state.calls });
            } else {
                delete state.message;
            }
            if (u?.seriesMissing) {
                state.message = textKey('server.seriesMissing', { before: state.message || '', series: u.seriesMissing });
            }
            seedCurrentVersion(uid);
            const graphJson = JSON.stringify(graph);
            model.saveMapAndGraph(uid, JSON.stringify(state), graphJson);
            if (!graph.updateStats || graph.updateStats.mode !== 'noop' || !model.listVersions(uid).some(v => v.created === Number(graph.created))) {
                model.saveVersion(uid, {
                    id: makeVersionId(graph.created, graphJson),
                    created: graph.created,
                    metaJson: JSON.stringify(buildVersionMeta(graph, state)),
                    graphJson
                });
            }
            syncAtlasDocsToWikis(uid, graph);
            void syncUserVault(uid, 'map').catch(err => console.warn('Obsidian vault sync warning:', err.message));
        }).catch(error => {
            if (!model.getMap(uid)) return;
            state.status = signal.aborted ? 'paused' : 'failed';
            state.message = signal.aborted ? textKey('server.mapStopped') :
                error.statusCode ? error.message : textKey('server.mapFailed');
            state.limited = !signal.aborted && error.statusCode === 429;
            write();
        }).finally(() => running.delete(uid));
        return { state, task };
    }

    /** Changes the entries of a book's wiki as a remark of the reader asked for: in the map, from which the wiki is drawn,
     *  and in the stored answer of the stretch (`key`), so that a map made anew has them too. */
    function amendWiki(uid, bookId, { key, edit, remark }) {
        if (running.has(uid)) throw httpError(409, t('server.libraryBusy'));
        const row = model.getMap(uid), graph = safeParseJson(row?.graph);
        const doc = graph?.documents?.find(({ id }) => id === bookId);
        if (!doc?.wikiGroups) throw httpError(404, t('server.remarkNoSessions'));
        doc.wikiGroups = edit(doc.wikiGroups);
        doc.remarks = [...(doc.remarks || []), remark];
        const graphJson = JSON.stringify(graph);
        model.saveMapAndGraph(uid, row.state, graphJson);
        model.amendVersion(uid, Number(graph.created), graphJson);
        const kept = safeParseJson(model.getNote(uid, bookId, key));
        if (kept) {
            const answer = kept.data || kept;
            answer.wikiGroups = edit(answer.wikiGroups || []);
            model.saveNote(uid, bookId, key, JSON.stringify(kept));
        }
        syncAtlasDocsToWikis(uid, { ...graph, documents: [doc] }, { amended: true });
        void syncUserVault(uid, 'wiki').catch(err => console.warn('Obsidian vault sync warning:', err.message));
    }

    function wikiEntries(uid) {
        const row = model.getMap(uid);
        const targets = row?.graph ? JSON.parse(row.graph).documents : [];
        return loadVisibleWikiEntries({ db, books, uid, targets, includeAll: true });
    }

    function queueVault(uid, operation) {
        const previous = vaultTasks.get(uid) || Promise.resolve();
        const task = previous.catch(() => {}).then(operation).finally(() => {
            if (vaultTasks.get(uid) === task) vaultTasks.delete(uid);
        });
        vaultTasks.set(uid, task);
        return task;
    }

    async function removeVault(uid, vDir) {
        vaultSnapshots.delete(uid);
        await activeVaultSearch?.closeVault(vDir, { removeCollection: true });
        await forgetVault(vDir);
    }

    async function materializeVault(uid, vDir, reason) {
        const row = model.getMap(uid);
        const targets = row?.graph ? JSON.parse(row.graph).documents : [];
        const mapEntries = loadVisibleWikiEntries({ db, books, uid, targets, includeAll: true });
        const vaultEntries = loadVisibleWikiEntries({ db, books, uid, targets, includeAll: true, includeUnified: true });
        const { graph } = status(uid, mapEntries);
        const entries = vaultEntries;
        const indexPath = path.join(vDir, '_index.md');
        if (!graph && !entries.length) {
            if (vaultSnapshots.has(uid) || existsSync(indexPath)) {
                await syncVault({ vaultDir: vDir, reason });
                await activeVaultSearch.indexVault(vDir);
                vaultSnapshots.delete(uid);
            }
            return null;
        }
        const snapshot = sha256(JSON.stringify([graph?.created, entries]));
        if (vaultSnapshots.get(uid) === snapshot && existsSync(indexPath)) return vDir;
        await syncVault({
            vaultDir: vDir,
            graph,
            wikiEntries: entries,
            updateStats: graph?.updateStats,
            reason
        });
        await activeVaultSearch.indexVault(vDir);
        vaultSnapshots.set(uid, snapshot);
        return vDir;
    }

    function syncUserVault(uid, reason = 'wiki') {
        const vDir = userVaultDir(uid);
        return vDir ? queueVault(uid, () => materializeVault(uid, vDir, reason)) : Promise.resolve(null);
    }

    async function vaultInfo(uid) {
        const vDir = userVaultDir(uid);
        if (!vDir) return null;
        return queueVault(uid, async () => {
            if (!await materializeVault(uid, vDir, 'wiki')) return { exists: false, ...await activeVaultSearch.status(vDir) };
            const [summary, search] = await Promise.all([vaultSummary(vDir), activeVaultSearch.status(vDir)]);
            return { ...summary, ...search };
        });
    }

    async function setHybrid(uid, enabled) {
        const dir = userVaultDir(uid);
        if (!dir) throw httpError(503, t('server.noVault'));
        await activeVaultSearch.setHybrid(dir, enabled);
        return activeVaultSearch.status(dir);
    }

    async function searchNotes(uid, query, signal) {
        if (typeof query !== 'string' || !query.trim() || query.length > 260) throw httpError(400, 'Arama ifadesini kontrol et.');
        const dir = await syncUserVault(uid);
        if (!dir) throw httpError(404, t('server.noNotesYet'));
        return activeVaultSearch.searchVault(dir, query, { signal, limit: 6, includeNeighbors: false });
    }

    async function exportUserVaultZip(uid) {
        const vDir = userVaultDir(uid);
        if (!vDir) throw httpError(404, t('server.noObsidian'));
        return queueVault(uid, async () => {
            if (!await materializeVault(uid, vDir, 'export')) throw httpError(404, t('server.nothingToExport'));
            return exportVaultZip(vDir);
        });
    }

    async function shutdown() {
        await Promise.allSettled(vaultTasks.values());
        if (ownsVaultSearch) await activeVaultSearch?.closeAll().catch(() => {});
    }

    function switchModel(uid, { provider, model: modelName, contextWindow = null, maxTokens = null } = {}) {
        const active = running.get(uid);
        if (!active || active.state.status !== 'running') {
            throw httpError(409, t('server.noLibraryJob'));
        }
        if (provider) active.state.provider = provider;
        if (modelName !== undefined) active.state.model = modelName;
        if (Number.isFinite(contextWindow) && contextWindow > 0) active.state.contextWindow = Math.floor(contextWindow);
        else delete active.state.contextWindow;
        if (Number.isFinite(maxTokens) && maxTokens > 0) active.state.maxTokens = Math.floor(maxTokens);
        else delete active.state.maxTokens;
        if (!(Number.isFinite(active.state.chunkLimit) && active.state.chunkLimit > 0)) {
            active.adaptiveState.limit = chunkLimitForModelLimits({
                contextWindow: active.state.contextWindow,
                maxTokens: active.state.maxTokens
            });
        }
        active.timeLeft.restart();
        active.write();
        return inWords(active.state, active.timeLeft);
    }

    async function generateVisual(uid, { bookIds, cutoffs, language, run, signal } = {}) {
        signal?.throwIfAborted();
        const row = model.getMap(uid);
        if (!row?.graph) throw httpError(404, t('server.mapFirst'));
        const graph = JSON.parse(row.graph);
        const docs = Array.isArray(graph.documents) ? graph.documents : [];
        const docIds = new Set(docs.map(d => d.id));
        let selectedIds;
        if (bookIds != null) {
            if (!Array.isArray(bookIds) || !bookIds.length) throw httpError(400, t('server.oneBook'));
            selectedIds = [...new Set(bookIds.map(id => String(id || '').trim()).filter(Boolean))];
            if (!selectedIds.length) throw httpError(400, t('server.oneBook'));
            for (const id of selectedIds) {
                own(uid, id);
                if (!docIds.has(id)) throw httpError(404, t('server.notOnMap'));
            }
        } else {
            selectedIds = docs.filter(d => { try { own(uid, d.id); return true; } catch { return false; } }).map(d => d.id);
        }
        const safeCutoffs = {};
        if (cutoffs && typeof cutoffs === 'object' && !Array.isArray(cutoffs)) {
            for (const id of selectedIds) {
                const c = cutoffs[id];
                if (c && typeof c === 'object' && !Array.isArray(c)) safeCutoffs[id] = c;
            }
        }
        const result = await generateVisualMap({
            graph,
            bookIds: selectedIds,
            cutoffs: safeCutoffs,
            language: language || graph.language || DEFAULT_LANGUAGE,
            run
        });
        signal?.throwIfAborted();
        return result;
    }

    return {
        start,
        busy: uid => running.has(uid),
        amendWiki,
        switchModel,
        classify,
        bookKinds,
        status,
        listVersions,
        getVersion,
        deleteVersion,
        wikiEntries,
        ensureAtlasWikisSynced,
        forget,
        generateVisual,
        cancel(uid) { running.get(uid)?.controller?.abort(); },
        vaultSearch: activeVaultSearch,
        syncUserVault,
        vaultInfo,
        setHybrid,
        searchNotes,
        exportVaultZip: exportUserVaultZip,
        shutdown
    };
}

module.exports = { createLibraryWiki, plan };
