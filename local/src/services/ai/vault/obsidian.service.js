'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const JSZip = require('../../../../../reader-core/libs/jszip.min.js');
const { writeAtomic } = require('../../../utils/atomic-file');
const { slugify, shortHash } = require('../../../utils/text');

function vaultDirFor(dataDir, uid) {
    const uidHash = crypto.createHash('sha256').update(String(uid || 'local')).digest('hex').slice(0, 24);
    return path.join(path.resolve(dataDir), 'vaults', uidHash);
}

function yamlEscape(value) {
    if (value == null) return 'null';
    if (typeof value === 'boolean' || typeof value === 'number') return String(value);
    const s = String(value).replace(/\r?\n/g, ' ').trim();
    if (!s) return '""';
    if (/^[a-zA-Z0-9._/-]+$/.test(s) && !/^(true|false|null|yes|no)$/i.test(s)) return s;
    return JSON.stringify(s);
}

function formatFrontmatter(fields) {
    const lines = ['---'];
    for (const [key, val] of Object.entries(fields)) {
        if (val === undefined) continue;
        if (Array.isArray(val)) {
            const cleanItems = val.filter(v => v != null && String(v).trim() !== '');
            if (!cleanItems.length) continue;
            lines.push(`${key}: [${cleanItems.map(yamlEscape).join(', ')}]`);
        } else {
            lines.push(`${key}: ${yamlEscape(val)}`);
        }
    }
    lines.push('---');
    return lines.join('\n');
}

function parseFrontmatter(markdown) {
    const text = String(markdown || '');
    const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match) return { data: {}, body: text };
    const data = {};
    let currentArrayKey = null;
    for (const rawLine of match[1].split(/\r?\n/)) {
        const listItem = rawLine.match(/^\s*-\s+(.*)$/);
        if (listItem && currentArrayKey) {
            data[currentArrayKey].push(parseYamlScalar(listItem[1]));
            continue;
        }
        currentArrayKey = null;
        const kv = rawLine.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
        if (!kv) continue;
        const [, key, rawVal] = kv;
        const val = rawVal.trim();
        if (!val) {
            data[key] = [];
            currentArrayKey = key;
        } else if (val.startsWith('[') && val.endsWith(']')) {
            const inner = val.slice(1, -1).trim();
            data[key] = inner ? splitYamlInlineList(inner).map(parseYamlScalar) : [];
        } else {
            data[key] = parseYamlScalar(val);
        }
    }
    return { data, body: text.slice(match[0].length) };
}

function splitYamlInlineList(inner) {
    const out = [];
    let cur = '';
    let inQuote = false;
    let quoteChar = '';
    let escaped = false;
    for (const ch of inner) {
        if (escaped) {
            cur += ch;
            escaped = false;
            continue;
        }
        if (inQuote && ch === '\\') {
            cur += ch;
            escaped = true;
            continue;
        }
        if (inQuote) {
            cur += ch;
            if (ch === quoteChar) inQuote = false;
            continue;
        }
        if (ch === '"' || ch === "'") {
            inQuote = true;
            quoteChar = ch;
            cur += ch;
            continue;
        }
        if (ch === ',') {
            out.push(cur.trim());
            cur = '';
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

function parseYamlScalar(raw) {
    const s = String(raw || '').trim();
    if (!s || s === 'null' || s === '~') return null;
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        if (s.startsWith('"')) {
            try { return JSON.parse(s); } catch {}
        }
        return s.slice(1, -1);
    }
    return s;
}

function extractWikilinks(markdown) {
    const text = String(markdown || '').replace(/```[\s\S]*?```/g, '');
    const links = [];
    const seen = new Set();
    const re = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const target = m[1].trim();
        const alias = (m[2] || '').trim();
        if (!target || seen.has(target)) continue;
        seen.add(target);
        links.push({ target, alias: alias || target });
    }
    return links;
}

function bookNoteStem(doc) {
    return `${slugify(doc.title, 44)}--${shortHash(doc.id)}`;
}

function wikiNoteStem(entry) {
    const key = `${entry.wikiId || entry.bookId || ''}:${entry.articleIndex ?? entry.id ?? entry.title}`;
    return `${slugify(entry.title, 44)}--${shortHash(key)}`;
}

function wikilink(relStem, label) {
    const cleanLabel = String(label || '').replace(/[\r\n|\[\]]+/g, ' ').trim();
    return cleanLabel ? `[[${relStem}|${cleanLabel}]]` : `[[${relStem}]]`;
}

function sourceLabel(src) {
    if (!src || typeof src !== 'string') return '';
    if (src.startsWith('P')) return `Sayfa ${src.slice(1)}`;
    if (src.startsWith('C')) return `Bölüm ${src.slice(1)}`;
    return src;
}

function defaultObsidianGraphJson() {
    return JSON.stringify({
        'collapse-filter': false,
        search: '',
        showTags: false,
        showAttachments: false,
        hideUnresolved: false,
        showOrphans: true,
        'collapse-color-groups': false,
        colorGroups: [
            { query: 'path:books', color: { a: 1, rgb: 7834879 } },
            { query: 'path:wiki', color: { a: 1, rgb: 6609362 } }
        ],
        'collapse-display': false,
        showArrow: true,
        textFadeMultiplier: 0,
        nodeSizeMultiplier: 1.1,
        lineSizeMultiplier: 1,
        'collapse-forces': false,
        centerStrength: 0.5,
        repelStrength: 10,
        linkStrength: 1,
        linkDistance: 240
    }, null, 2) + '\n';
}

function buildVaultFiles({ graph, wikiEntries = [], updateStats = null }) {
    const files = new Map();
    const docs = Array.isArray(graph?.documents) ? graph.documents : [];
    const groups = Array.isArray(graph?.groups) ? graph.groups : [];
    const links = Array.isArray(graph?.links) ? graph.links : [];

    const wikiKeyOf = w => `${w.wikiId || ''}:${w.articleIndex ?? w.id ?? w.title}`;
    const allWikis = [...new Map(wikiEntries.filter(w => w?.title).map(w => [wikiKeyOf(w), w])).values()];

    // Build book list (graph documents, or books inferred from wiki entries if no graph yet).
    const effectiveDocs = docs.length ? docs : [...new Map(
        allWikis.filter(w => w.bookId).map(w => [w.bookId, {
            id: w.bookId,
            title: w.bookTitle || w.bookId,
            pdf: false,
            read: 0,
            total: 0,
            notes: []
        }])
    ).values()];

    const bookStemById = new Map();
    const bookDocById = new Map();
    const groupTitleByBookIdx = new Map();
    groups.forEach(g => {
        for (const idx of (g.books || [])) groupTitleByBookIdx.set(idx, g.title);
    });

    effectiveDocs.forEach(doc => {
        bookStemById.set(doc.id, `books/${bookNoteStem(doc)}`);
        bookDocById.set(doc.id, doc);
    });

    const wikiStemByEntryId = new Map();
    const wikiStemByKey = new Map();
    for (const w of allWikis) {
        const stem = `wiki/${wikiNoteStem(w)}`;
        if (w.id) wikiStemByEntryId.set(w.id, stem);
        wikiStemByKey.set(wikiKeyOf(w), stem);
    }

    const resolveSideLink = side => {
        if (!side) return null;
        if (side.wikiEntryId && wikiStemByEntryId.has(side.wikiEntryId)) {
            return { stem: wikiStemByEntryId.get(side.wikiEntryId), label: side.wikiTitle || 'Wiki maddesi' };
        }
        if (side.wikiId != null && side.articleIndex != null) {
            const k = `${side.wikiId}:${side.articleIndex}`;
            if (wikiStemByKey.has(k)) return { stem: wikiStemByKey.get(k), label: side.wikiTitle || 'Wiki maddesi' };
        }
        const doc = effectiveDocs[side.book];
        if (!doc) return null;
        const noteTitle = side.note != null ? doc.notes?.[side.note]?.title : null;
        return {
            stem: bookStemById.get(doc.id),
            label: noteTitle ? `${doc.title} · ${noteTitle}` : doc.title
        };
    };

    // 1. Book notes
    effectiveDocs.forEach((doc, idx) => {
        const stem = bookStemById.get(doc.id);
        const groupTitle = groupTitleByBookIdx.get(idx) || null;
        const bookWikis = allWikis.filter(w => (w.bookIds || [w.bookId]).includes(doc.id));
        const tags = ['book'];
        if (groupTitle) tags.push(slugify(groupTitle, 32));

        const lines = [
            formatFrontmatter({
                type: 'book',
                book_id: doc.id,
                title: doc.title,
                group: groupTitle,
                pdf: !!doc.pdf,
                kind: doc.kind,
                page_limit: doc.page,
                boundary: doc.boundary ?? null,
                read: doc.read ?? 0,
                total: doc.total ?? 0,
                duplicate_of: doc.duplicateOf || undefined,
                content_sig: doc.contentSig || undefined,
                wiki_sig: doc.wikiSig || undefined,
                tags
            }),
            '',
            `# ${doc.title}`,
            ''
        ];

        const metaParts = [
            groupTitle ? `Küme: **${groupTitle}**` : null,
            doc.read ? `İncelenen: ${doc.read}/${doc.total} ${doc.pdf ? 'sayfa' : 'bölüm'}` : 'Yalnızca başlık / wiki'
        ].filter(Boolean);
        lines.push(metaParts.join(' · '), '');

        const bookLinks = links.filter(l => l.from?.book === idx || l.to?.book === idx);
        if (bookLinks.length) {
            lines.push('## Bağlantılar', '');
            for (const link of bookLinks) {
                const otherSide = link.from.book === idx ? link.to : link.from;
                const resolved = resolveSideLink(otherSide);
                if (!resolved) continue;
                const relBadge = link.relation ? ` (**${link.relation}**)` : '';
                lines.push(`- ${wikilink(resolved.stem, resolved.label)}${relBadge}: ${link.why}`);
            }
            lines.push('');
        }

        if (bookWikis.length) {
            lines.push('## Kayıtlı Wiki Maddeleri', '');
            for (const w of bookWikis) {
                const wStem = wikiStemByKey.get(wikiKeyOf(w));
                const pagePart = w.page ? ` (s. ${w.page})` : '';
                const catPart = w.category ? ` · ${w.category}` : '';
                lines.push(`- ${wikilink(wStem, w.title)}${pagePart}${catPart}`);
            }
            lines.push('');
        }

        const conceptNotes = (doc.notes || []).filter(n => !n.exercise);
        if (conceptNotes.length) {
            lines.push('## Kavramlar', '');
            for (const note of conceptNotes) {
                lines.push(`### ${note.title}`, '', note.text, '');
                if (note.quote) {
                    const src = sourceLabel(note.source);
                    lines.push(`> ${note.quote}${src ? ` — *${src}*` : ''}`, '');
                }
            }
        }

        files.set(`${stem}.md`, lines.join('\n').trimEnd() + '\n');
    });

    // 2. Wiki entry notes (spoiler-filtered for fiction, unlimited for nonfiction)
    for (const w of allWikis) {
        const stem = wikiStemByKey.get(wikiKeyOf(w));
        const tags = ['wiki'];
        if (w.kind) tags.push(slugify(w.kind, 24));
        if (w.category) tags.push(slugify(w.category, 32));

        const lines = [
            formatFrontmatter({
                type: 'wiki',
                entry_id: w.id || undefined,
                wiki_id: w.wikiId || undefined,
                article_index: w.articleIndex ?? undefined,
                book_id: w.bookId || undefined,
                book_title: w.bookTitle || undefined,
                category: w.category || undefined,
                kind: w.kind || undefined,
                volume: w.volume ?? undefined,
                page: w.page ?? undefined,
                tags
            }),
            '',
            `# ${w.title}`,
            ''
        ];

        const ownerBookStems = (w.bookIds || [w.bookId])
            .filter(bid => bookStemById.has(bid))
            .map(bid => wikilink(bookStemById.get(bid), bookDocById.get(bid)?.title || bid));
        const metaLine = [
            ownerBookStems.length ? `Kaynak: ${ownerBookStems.join(', ')}` : (w.bookTitle ? `Kaynak: ${w.bookTitle}` : null),
            w.category || null,
            w.volume != null ? `${w.volume}. cilt` : null,
            w.page ? `Sayfa ${w.page}` : null
        ].filter(Boolean);
        if (metaLine.length) lines.push(metaLine.join(' · '), '');
        if (Array.isArray(w.paragraphs) && w.paragraphs.length) {
            for (const p of w.paragraphs) {
                if (p.text) lines.push(p.text, '');
                if (p.quote) {
                    const src = p.source ? sourceLabel(p.source) : '';
                    lines.push(`> ${p.quote}${src ? ` — *${src}*` : ''}`, '');
                }
            }
        } else {
            if (w.excerpt) lines.push(w.excerpt, '');
            if (w.quote) lines.push(`> ${w.quote}`, '');
        }

        const relatedLinks = links.filter(l => {
            const matchSide = side => (side?.wikiEntryId && w.id && side.wikiEntryId === w.id)
                || (side?.wikiId && w.wikiId && side.wikiId === w.wikiId && side.articleIndex === w.articleIndex);
            return matchSide(l.from) || matchSide(l.to);
        });
        if (relatedLinks.length) {
            lines.push('## Harita Bağlantıları', '');
            for (const link of relatedLinks) {
                const isFrom = (link.from?.wikiEntryId && link.from.wikiEntryId === w.id)
                    || (link.from?.wikiId === w.wikiId && link.from?.articleIndex === w.articleIndex);
                const other = resolveSideLink(isFrom ? link.to : link.from);
                if (!other) continue;
                const relBadge = link.relation ? ` (**${link.relation}**)` : '';
                lines.push(`- ${wikilink(other.stem, other.label)}${relBadge}: ${link.why}`);
            }
            lines.push('');
        }

        files.set(`${stem}.md`, lines.join('\n').trimEnd() + '\n');
    }

    // 3. Master _index.md (Karpathy LLM Wiki compact catalog)
    const indexLines = [
        formatFrontmatter({
            type: 'index',
            books: effectiveDocs.length,
            wiki_entries: allWikis.length,
            links: links.length,
            provider: graph?.provider || undefined,
            model: graph?.model || undefined,
            update_mode: updateStats?.mode || undefined,
            updated_at: graph?.created ? new Date(graph.created).toISOString() : undefined
        }),
        '',
        '# Kütüphane Bilgi Kasası (Index)',
        '',
        `${effectiveDocs.length} kitap · ${allWikis.length} wiki maddesi · ${links.length} bağlantı` +
            (graph?.model ? ` · ${graph.model}` : ''),
        ''
    ];

    if (groups.length) {
        indexLines.push('## Konu Kümeleri', '');
        for (const g of groups) {
            indexLines.push(`### ${g.title}`, '');
            for (const idx of (g.books || [])) {
                const doc = effectiveDocs[idx];
                if (!doc) continue;
                const wCount = allWikis.filter(w => (w.bookIds || [w.bookId]).includes(doc.id)).length;
                const noteCount = (doc.notes || []).filter(n => !n.exercise).length;
                const badge = [
                    noteCount ? `${noteCount} kavram` : null,
                    wCount ? `${wCount} wiki` : null
                ].filter(Boolean).join(', ');
                indexLines.push(`- ${wikilink(bookStemById.get(doc.id), doc.title)}${badge ? ` (${badge})` : ''}`);
            }
            indexLines.push('');
        }
    } else if (effectiveDocs.length) {
        indexLines.push('## Kitaplar', '');
        for (const doc of effectiveDocs) {
            indexLines.push(`- ${wikilink(bookStemById.get(doc.id), doc.title)}`);
        }
        indexLines.push('');
    }

    if (links.length) {
        indexLines.push('## Kitaplar ve Kavramlar Arası Bağlantılar', '');
        for (const link of links) {
            const a = resolveSideLink(link.from);
            const b = resolveSideLink(link.to);
            if (!a || !b) continue;
            const rel = link.relation ? ` — *${link.relation}* — ` : ' ↔ ';
            indexLines.push(`- ${wikilink(a.stem, a.label)}${rel}${wikilink(b.stem, b.label)}: ${link.why}`);
        }
        indexLines.push('');
    }

    files.set('_index.md', indexLines.join('\n').trimEnd() + '\n');
    return {
        files,
        bookFiles: effectiveDocs.length,
        wikiFiles: allWikis.length,
        pathFiles: 0
    };
}

async function syncVault({ vaultDir, graph = null, wikiEntries = [], updateStats = null, reason = 'sync' }) {
    const root = path.resolve(vaultDir);
    await Promise.all([
        fsp.mkdir(path.join(root, 'books'), { recursive: true }),
        fsp.mkdir(path.join(root, 'wiki'), { recursive: true }),
        fsp.mkdir(path.join(root, '.obsidian'), { recursive: true })
    ]);

    const graphCfgPath = path.join(root, '.obsidian', 'graph.json');
    if (!fs.existsSync(graphCfgPath)) {
        await fsp.writeFile(graphCfgPath, defaultObsidianGraphJson(), 'utf8');
    }

    const { files, bookFiles, wikiFiles, pathFiles } = buildVaultFiles({ graph, wikiEntries, updateStats });
    if (!graph && !wikiEntries.length) {
        files.delete('_index.md');
        await fsp.rm(path.join(root, '_index.md'), { force: true });
    }
    let written = 0;
    let unchanged = 0;
    let removed = 0;

    // Diff-write only changed Markdown files.
    for (const [relPath, content] of files.entries()) {
        const full = path.join(root, relPath);
        const existing = await fsp.readFile(full, 'utf8').catch(() => null);
        if (existing === content) {
            unchanged++;
            continue;
        }
        await writeAtomic(full, content);
        written++;
    }

    // Prune stale Markdown files in managed subdirectories (including legacy paths/).
    for (const sub of ['books', 'wiki', 'paths']) {
        const dir = path.join(root, sub);
        const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const ent of entries) {
            if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
            const rel = `${sub}/${ent.name}`;
            if (!files.has(rel)) {
                await fsp.rm(path.join(dir, ent.name), { force: true });
                removed++;
            }
        }
        if (sub === 'paths') {
            const left = await fsp.readdir(dir).catch(() => []);
            if (!left.length) await fsp.rmdir(dir).catch(() => {});
        }
    }

    // Append concise entry to _log.md (Karpathy LLM Wiki incremental log).
    if (written > 0 || removed > 0) {
        const logPath = path.join(root, '_log.md');
        const ts = new Date().toISOString();
        const mode = updateStats?.mode || reason;
        const statsBits = updateStats
            ? `reused=${updateStats.reusedBooks || 0} reviewed=${updateStats.reviewedBooks || 0} wiki=${updateStats.wikiUpdatedBooks || 0} removed=${updateStats.removedBooks || 0} synthCalls=${updateStats.synthesisCalls ?? 0}`
            : `written=${written} removed=${removed}`;
        const entryLine = `- \`${ts}\` **${mode}** · books=${bookFiles} wikis=${wikiFiles} · files(+${written}/-${removed}/=${unchanged}) · ${statsBits}`;
        const prev = await fsp.readFile(logPath, 'utf8').catch(() => '# Kasa Güncelleme Günlüğü\n\n');
        const header = prev.startsWith('#') ? prev.split('\n').slice(0, 2).join('\n') : '# Kasa Güncelleme Günlüğü\n';
        const bodyLines = prev.split('\n').filter(l => l.startsWith('- '));
        bodyLines.push(entryLine);
        const trimmed = bodyLines.slice(-200);
        await writeAtomic(logPath, `${header}\n${trimmed.join('\n')}\n`);
    }

    return {
        vaultDir: root,
        written,
        unchanged,
        removed,
        totalFiles: files.size,
        bookFiles,
        wikiFiles,
        pathFiles
    };
}

async function listVaultMarkdownFiles(vaultDir) {
    const root = path.resolve(vaultDir);
    const out = [];
    const walk = async (dir, prefix) => {
        const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const ent of entries) {
            if (ent.name.startsWith('.')) continue;
            const full = path.join(dir, ent.name);
            const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
            if (ent.isDirectory()) {
                await walk(full, rel);
            } else if (ent.isFile() && ent.name.endsWith('.md')) {
                out.push({ rel, full });
            }
        }
    };
    await walk(root, '');
    return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

async function readVaultGraph(vaultDir) {
    const mdFiles = await listVaultMarkdownFiles(vaultDir);
    const nodes = [];
    const byKey = new Map();
    const rawLinks = new Map();

    for (const file of mdFiles) {
        if (file.rel === '_log.md') continue;
        const content = await fsp.readFile(file.full, 'utf8').catch(() => '');
        const { data, body } = parseFrontmatter(content);
        const stem = file.rel.replace(/\.md$/i, '');
        const base = path.posix.basename(stem);
        const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
        const title = String(data.title || heading || base);
        const node = {
            path: file.rel,
            stem,
            title,
            type: data.type || (file.rel.startsWith('books/') ? 'book' : file.rel.startsWith('wiki/') ? 'wiki' : 'note'),
            bookId: data.book_id || null,
            wikiId: data.wiki_id || null,
            articleIndex: Number.isInteger(data.article_index) ? data.article_index : null,
            category: data.category || null,
            group: data.group || null,
            kind: data.kind || null,
            page: Number.isInteger(data.page) ? data.page : null,
            volume: Number.isInteger(data.volume) ? data.volume : null,
            tags: Array.isArray(data.tags) ? data.tags : [],
            outlinks: [],
            backlinks: []
        };
        nodes.push(node);
        byKey.set(file.rel.toLowerCase(), node);
        byKey.set(stem.toLowerCase(), node);
        byKey.set(base.toLowerCase(), node);
        if (title) byKey.set(title.toLowerCase(), node);
        if (node.bookId && node.type === 'book') byKey.set(`book:${node.bookId}`.toLowerCase(), node);
        rawLinks.set(node.path, extractWikilinks(body));
    }

    const resolveNode = ref => {
        if (!ref) return null;
        const raw = String(ref).trim().replace(/\\/g, '/').replace(/\.md$/i, '');
        return byKey.get(raw.toLowerCase()) || byKey.get(path.posix.basename(raw).toLowerCase()) || null;
    };

    const edges = [];
    const seenEdges = new Set();
    for (const node of nodes) {
        const links = rawLinks.get(node.path) || [];
        for (const l of links) {
            const target = resolveNode(l.target);
            if (!target || target.path === node.path) continue;
            const key = `${node.path}->${target.path}`;
            if (seenEdges.has(key)) continue;
            seenEdges.add(key);
            node.outlinks.push(target.path);
            target.backlinks.push(node.path);
            edges.push({ from: node.path, to: target.path });
        }
    }

    const orphans = nodes
        .filter(n => n.path !== '_index.md' && !n.outlinks.length && !n.backlinks.length)
        .map(n => n.path);

    const neighbors = (ref, depth = 1) => {
        const start = resolveNode(ref);
        if (!start) return [];
        const maxDepth = Math.max(1, Math.min(3, Number(depth) || 1));
        const visited = new Map([[start.path, 0]]);
        const queue = [start];
        const out = [];
        while (queue.length) {
            const cur = queue.shift();
            const d = visited.get(cur.path);
            if (d >= maxDepth) continue;
            const adj = [...new Set([...cur.outlinks, ...cur.backlinks])];
            for (const nextPath of adj) {
                if (visited.has(nextPath)) continue;
                const nextNode = byKey.get(nextPath.toLowerCase());
                if (!nextNode || nextNode.path === '_index.md') continue;
                visited.set(nextPath, d + 1);
                out.push({ depth: d + 1, node: nextNode });
                queue.push(nextNode);
            }
        }
        return out;
    };

    const shortestPath = (fromRef, toRef) => {
        const start = resolveNode(fromRef);
        const goal = resolveNode(toRef);
        if (!start || !goal) return null;
        if (start.path === goal.path) return [start.path];
        const prev = new Map([[start.path, null]]);
        const queue = [start];
        while (queue.length) {
            const cur = queue.shift();
            const adj = [...new Set([...cur.outlinks, ...cur.backlinks])];
            for (const nextPath of adj) {
                if (prev.has(nextPath) || nextPath === '_index.md') continue;
                prev.set(nextPath, cur.path);
                if (nextPath === goal.path) {
                    const chain = [];
                    let p = goal.path;
                    while (p) {
                        chain.push(p);
                        p = prev.get(p);
                    }
                    return chain.reverse();
                }
                const nextNode = byKey.get(nextPath.toLowerCase());
                if (nextNode) queue.push(nextNode);
            }
        }
        return null;
    };

    return { nodes, edges, orphans, resolveNode, neighbors, shortestPath };
}

async function exportVaultZip(vaultDir) {
    const root = path.resolve(vaultDir);
    const zip = new JSZip();
    const mdFiles = await listVaultMarkdownFiles(root);
    for (const file of mdFiles) {
        const content = await fsp.readFile(file.full);
        zip.file(file.rel, content);
    }
    const graphCfg = path.join(root, '.obsidian', 'graph.json');
    if (fs.existsSync(graphCfg)) {
        zip.file('.obsidian/graph.json', await fsp.readFile(graphCfg));
    } else {
        zip.file('.obsidian/graph.json', defaultObsidianGraphJson());
    }
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

async function vaultSummary(vaultDir) {
    const root = path.resolve(vaultDir);
    if (!fs.existsSync(root)) return { exists: false, totalFiles: 0, bookFiles: 0, wikiFiles: 0, pathFiles: 0, hasIndex: false };
    const mdFiles = await listVaultMarkdownFiles(root);
    const bookFiles = mdFiles.filter(f => f.rel.startsWith('books/')).length;
    const wikiFiles = mdFiles.filter(f => f.rel.startsWith('wiki/')).length;
    const pathFiles = mdFiles.filter(f => f.rel.startsWith('paths/')).length;
    return {
        exists: mdFiles.length > 0,
        totalFiles: mdFiles.length,
        bookFiles,
        wikiFiles,
        pathFiles,
        hasIndex: mdFiles.some(f => f.rel === '_index.md')
    };
}

async function forgetVault(vaultDir) {
    await fsp.rm(path.resolve(vaultDir), { recursive: true, force: true }).catch(() => {});
}

module.exports = {
    vaultDirFor,
    slugify,
    bookNoteStem,
    wikiNoteStem,
    parseFrontmatter,
    extractWikilinks,
    buildVaultFiles,
    syncVault,
    listVaultMarkdownFiles,
    readVaultGraph,
    exportVaultZip,
    vaultSummary,
    forgetVault
};
