import { live, t } from '../frontend/src/i18n/index.js';
import { percent } from './wiki-page.js';
import { mountNetwork } from './wiki-map-canvas.js';
import { holdsWords, searchEntries } from './wiki-map-search.js';
import { bookTies, pairKey, strongestFirst, strongestTies } from './wiki-map-ties.js';

const el = id => document.getElementById('wiki-' + id);

// Curated celestial / mineral cluster hues harmonized for deep obsidian (#090B0F).
const colors = [
    '#A78BFA', // Amethyst
    '#60A5FA', // Celestial blue
    '#34D399', // Emerald jade
    '#F59E0B', // Warm amber gold
    '#F472B6', // Rose quartz
    '#38BDF8', // Glacier cyan
    '#FB923C', // Burnished copper
    '#C084FC', // Soft orchid
    '#86EFAC'  // Sage
];
const color = id => colors[Math.abs(id || 0) % colors.length];
const svgNS = 'http://www.w3.org/2000/svg';

function seeded(seed) {
    let t = (seed >>> 0) || 1;
    return () => {
        t += 0x6D2B79F5;
        let r = Math.imul(t ^ (t >>> 15), 1 | t);
        r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
}

// Keep one handle for a pair with no higher-degree neighbor. A disconnected
// title is still reachable from search, category filters and the audit list.
export function overviewNodes(entries) {
    const byId = new Map(entries.map(e => [e.id, e]));
    const main = entries.filter(e => {
        // Keep edition-only matches in the comparison view.
        if (e.ownerBookIds?.size === 1 && [...e.links].every(([id, type]) => e.ownerBookIds.has(id) || type === 'edition')) return false;
        if (e.links.size !== 1) return e.links.size > 1;
        const peer = byId.get(e.links.keys().next().value);
        return peer?.links.size === 1 && (e.kind !== peer.kind ? e.kind === 'book' : e.id < peer.id);
    });
    return main.length ? main : entries;
}

// True when a concept/theme bridges multiple books rather than belonging solely to one book.
export function isCrossBookBridge(entry) {
    if (!entry || entry.kind === 'book') return false;
    if (entry.kind === 'theme') return true;
    if ((entry.relatedBookIds?.size || 0) > 1) return true;
    if (entry.ownerBookIds?.size) {
        return [...entry.links].some(([id, type]) => type !== 'local' && !entry.ownerBookIds.has(id));
    }
    return [...entry.links.values()].some(type => type !== 'local') && entry.links.size > 1;
}

// Return the focused node and its ordered neighborhood for the Library Atlas.
// Focusing a concept node surfaces every book covering that concept or its linked
// peers alongside the linked concepts themselves so shared-topic books stay selectable.
// Focusing a book defaults to cross-book bridge concepts (unless includeLocalNotes is true
// or the book has no cross-book links yet) so the focused view immediately reveals WHY
// this book connects to other books rather than a noisy radial dandelion of chapter notes.
export function expandedAtlasNeighborhood(expanded, entries, { includeLocalNotes = true } = {}) {
    if (!expanded) return [];
    const included = new Set([expanded.id]);
    const neighbors = [];
    const push = entry => {
        if (!entry || included.has(entry.id)) return;
        included.add(entry.id);
        neighbors.push(entry);
    };
    if (expanded.kind === 'note' || expanded.kind === 'wiki' || expanded.kind === 'theme') {
        for (const bookIdx of (expanded.relatedBookIds || [])) push(entries[bookIdx]);
        for (const entry of entries) {
            if (expanded.links.has(entry.id)) push(entry);
        }
        neighbors.sort((a, b) => {
            const rank = e => e.kind === 'book' ? (expanded.ownerBookIds?.has(e.bookIndex) ? 0 : 1) : 2;
            return rank(a) - rank(b) || b.links.size - a.links.size || a.id - b.id;
        });
    } else {
        const directBooks = [];
        const bridgeConcepts = [];
        const localConcepts = [];
        for (const entry of entries) {
            if (!expanded.links.has(entry.id)) continue;
            if (entry.kind === 'book') directBooks.push(entry);
            else if (isCrossBookBridge(entry)) bridgeConcepts.push(entry);
            else localConcepts.push(entry);
        }
        const hasCrossBook = directBooks.length > 0 || bridgeConcepts.length > 0;
        for (const b of directBooks) push(b);
        for (const c of bridgeConcepts) push(c);
        if (includeLocalNotes || !hasCrossBook) {
            for (const c of localConcepts) push(c);
        }
        neighbors.sort((a, b) => {
            const rank = e => e.kind === 'book' ? 0 : (isCrossBookBridge(e) ? 1 : 2);
            return rank(a) - rank(b) || b.links.size - a.links.size || a.id - b.id;
        });
    }
    return [expanded, ...neighbors];
}

// In a two-edition category, align each connected set of concepts on a row.
// A split or merged passage can have several notes on one side.
export function editionLayout(nodes, width) {
    const books = nodes.filter(n => n.kind === 'book');
    if (books.length !== 2 || !books[0].editions?.has(books[1].id) || nodes.length === 2) return null;
    const items = new Map(nodes.filter(n => n.kind !== 'book').map(n => [n.id, n]));
    const column = item => books.findIndex(book => item.ownerBookIds?.has(book.id));
    if ([...items.values()].some(item => column(item) < 0 || item.ownerBookIds.size !== 1)) return null;
    const positions = new Map();
    const rowHeight = width < 510 ? 96 : 68;
    const columnWidth = width * (width < 510 ? .42 : .40);
    const put = (item, side, row) => positions.set(item.id, {
        x: side ? width - columnWidth : columnWidth, y: (row + .5) * rowHeight,
        cell: columnWidth + 18, side: side ? 'right' : 'left'
    });
    books.forEach((book, i) => put(book, i, 0));
    let row = 1, matches = 0;
    const singles = [[], []];
    for (const start of items.values()) {
        const group = [[], []];
        const queue = [start];
        items.delete(start.id);
        for (const item of queue) {
            group[column(item)].push(item);
            for (const [id, type] of item.links) {
                if (type !== 'edition') continue;
                if (column(item) === 0) matches++;
                if (!items.has(id)) continue;
                queue.push(items.get(id));
                items.delete(id);
            }
        }
        if (queue.length === 1) {
            singles[column(start)].push(start);
            continue;
        }
        const rows = Math.max(group[0].length, group[1].length);
        group.forEach((side, i) => side.forEach((item, j) => put(item, i, row + j + (rows - side.length) / 2)));
        row += rows;
    }
    singles.forEach((side, i) => side.forEach((item, j) => put(item, i, row + j)));
    const height = (row + Math.max(singles[0].length, singles[1].length)) * rowHeight;
    return { positions, height, matches };
}

// Organic cluster-aware force-directed constellation layout (Obsidian Graph style).
// Deterministic seeded initial placement + pre-settled physics so clusters form
// recognizable luminous galaxies with generous breathing room and zero overlap.
function constellationLayout(nodes, width, stageHeight, atlas, seedOffset = 0) {
    const n = nodes.length;
    const positions = new Map();
    const cx = width / 2;
    const cy = stageHeight / 2;

    if (n === 0) return { positions, width, height: stageHeight };
    if (n === 1) {
        positions.set(nodes[0].id, { x: cx, y: cy, cell: 170 });
        return { positions, width, height: stageHeight };
    }
    if (n === 2) {
        const span = Math.min(width * 0.24, 180);
        positions.set(nodes[0].id, { x: cx - span, y: cy - 10, cell: 165 });
        positions.set(nodes[1].id, { x: cx + span, y: cy + 10, cell: 165 });
        return { positions, width, height: stageHeight };
    }

    const rand = seeded(2654435761 + n * 97 + seedOffset * 7919);
    const categories = [...new Set(nodes.map(item => item.category))];
    const catCenters = new Map();
    const cols = Math.max(1, Math.ceil(Math.sqrt(categories.length * 1.6)));
    const rows = Math.max(1, Math.ceil(categories.length / cols));
    const spanW = Math.max(width * 0.74, cols * 280);
    const spanH = Math.max(stageHeight * 0.64, rows * 210);
    categories.forEach((cat, idx) => {
        if (categories.length === 1) {
            catCenters.set(cat, { x: cx, y: cy });
        } else {
            const col = idx % cols;
            const row = Math.floor(idx / cols);
            const fx = cols > 1 ? (col / (cols - 1) - 0.5) : 0;
            const fy = rows > 1 ? (row / (rows - 1) - 0.5) : 0;
            catCenters.set(cat, {
                x: cx + fx * spanW + (rand() - 0.5) * 90,
                y: cy + fy * spanH + (rand() - 0.5) * 70
            });
        }
    });

    const nodeIndex = new Map(nodes.map((item, i) => [item.id, i]));
    const books = nodes.filter(item => item.kind === 'book');
    const bookOrder = new Map(books.map((b, i) => [b.id, i]));

    // Topology-driven organic seeding (never forced into a star/circle):
    // books distribute across a breathable 2D field by cluster/sequence, then real
    // semantic springs dictate the final geometry (chains, clusters, bridges, trees).
    const sim = nodes.map(item => {
        const cat = catCenters.get(item.category) || { x: cx, y: cy };
        const isBook = atlas && (item.kind === 'book' || item.kind === 'theme');
        const degree = item.links.size;
        const radius = isBook
            ? Math.min(72, 46 + Math.sqrt(degree) * 3.0)
            : Math.min(44, 28 + Math.sqrt(degree) * 2.2);
        let x, y;
        if (isBook && books.length > 1) {
            const bIdx = bookOrder.get(item.id) || 0;
            const frac = books.length > 1 ? (bIdx / (books.length - 1) - 0.5) : 0;
            const lane = (bIdx % 2 === 0 ? -1 : 1) * (55 + rand() * 85);
            x = cat.x * 0.45 + (cx + frac * Math.max(width * 0.72, books.length * 110)) * 0.55 + (rand() - 0.5) * 70;
            y = cat.y * 0.45 + (cy + lane) * 0.55 + (rand() - 0.5) * 70;
        } else {
            x = cat.x + (rand() - 0.5) * Math.min(width * 0.65, 360);
            y = cat.y + (rand() - 0.5) * Math.min(stageHeight * 0.55, 240);
        }
        return { item, id: item.id, isBook, degree, radius, x, y, vx: 0, vy: 0, cat };
    });

    // Build unique undirected spring edge list within shown nodes.
    const edges = [];
    const seenPairs = new Set();
    for (let i = 0; i < n; i++) {
        const a = sim[i];
        for (const [targetId, type] of a.item.links) {
            const j = nodeIndex.get(targetId);
            if (j == null || j === i) continue;
            const key = i < j ? `${i}:${j}` : `${j}:${i}`;
            if (seenPairs.has(key)) continue;
            seenPairs.add(key);
            const b = sim[j];
            const bothBooks = a.isBook && b.isBook;
            const rest = bothBooks
                ? (n > 30 ? 255 : 225)
                : (a.isBook || b.isBook)
                    ? (n > 30 ? 150 : 134)
                    : (type === 'shared' ? 160 : 122);
            const strength = bothBooks ? 0.018 : (type === 'shared' ? 0.016 : 0.032);
            edges.push({ i, j, rest, strength });
        }
    }

    // Pull concepts toward the centroid of their connected books before iterating.
    for (const s of sim) {
        if (s.isBook) continue;
        let sx = 0, sy = 0, count = 0;
        for (const targetId of s.item.links.keys()) {
            const j = nodeIndex.get(targetId);
            if (j != null && sim[j].isBook) {
                sx += sim[j].x;
                sy += sim[j].y;
                count++;
            }
        }
        if (count > 0) {
            const a = rand() * Math.PI * 2;
            const jitter = count === 1 ? 102 : 48;
            s.x = sx / count + Math.cos(a) * jitter * 1.15;
            s.y = sy / count + Math.sin(a) * jitter * 0.85;
        }
    }

    // Pre-settle deterministic force simulation with wide landscape aspect ratio.
    const ticks = n <= 90 ? 220 : n <= 160 ? 140 : 85;
    const repulsionBase = n > 50 ? 11500 : n > 25 ? 14500 : 17500;
    const gravity = 0.012;
    const clusterPull = categories.length > 1 ? 0.013 : 0;

    for (let tick = 0; tick < ticks; tick++) {
        const cooling = 1 - (tick / ticks) * 0.78;
        const damping = 0.80;

        // Pairwise repulsion + soft collision clearance
        for (let i = 0; i < n; i++) {
            const a = sim[i];
            for (let j = i + 1; j < n; j++) {
                const b = sim[j];
                let dx = b.x - a.x;
                let dy = b.y - a.y;
                let distSq = dx * dx + dy * dy;
                if (distSq < 1) {
                    dx = (rand() - 0.5) * 2;
                    dy = (rand() - 0.5) * 2;
                    distSq = dx * dx + dy * dy;
                }
                const dist = Math.sqrt(distSq);
                const weight = (a.isBook ? 1.55 : 1) * (b.isBook ? 1.55 : 1);
                let force = (repulsionBase * weight) / (distSq + 320);
                const minGap = a.radius + b.radius + (a.isBook && b.isBook ? 64 : 34);
                if (dist < minGap) {
                    force += (minGap - dist) * 0.25;
                }
                const fx = (dx / dist) * force;
                const fy = (dy / dist) * force;
                a.vx -= fx;
                a.vy -= fy;
                b.vx += fx;
                b.vy += fy;
            }
        }

        // Link springs
        for (const e of edges) {
            const a = sim[e.i];
            const b = sim[e.j];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const dist = Math.hypot(dx, dy) || 1;
            const delta = dist - e.rest;
            const f = delta * e.strength;
            const fx = (dx / dist) * f;
            const fy = (dy / dist) * f;
            const wA = a.isBook ? 0.62 : 1.0;
            const wB = b.isBook ? 0.62 : 1.0;
            a.vx += fx * wA;
            a.vy += fy * wA;
            b.vx -= fx * wB;
            b.vy -= fy * wB;
        }

        // Wide landscape elliptical gravity (gentler horizontally so constellation fills wide screens)
        for (const s of sim) {
            s.vx += (cx - s.x) * gravity * 0.62;
            s.vy += (cy - s.y) * gravity * 1.28;
            if (clusterPull) {
                s.vx += (s.cat.x - s.x) * clusterPull;
                s.vy += (s.cat.y - s.y) * clusterPull;
            }
            s.vx *= damping;
            s.vy *= damping;
            const maxStep = 30 * cooling + 2;
            const speed = Math.hypot(s.vx, s.vy);
            if (speed > maxStep) {
                s.vx = (s.vx / speed) * maxStep;
                s.vy = (s.vy / speed) * maxStep;
            }
            s.x += s.vx;
            s.y += s.vy;
        }
    }

    // Final crisp collision relaxation pass so hubs and stars maintain breathable space.
    for (let pass = 0; pass < 16; pass++) {
        for (let i = 0; i < n; i++) {
            const a = sim[i];
            for (let j = i + 1; j < n; j++) {
                const b = sim[j];
                const dx = b.x - a.x;
                const dy = b.y - a.y;
                const dist = Math.hypot(dx, dy) || 0.1;
                const minDist = a.radius + b.radius + (a.isBook && b.isBook ? 54 : 24);
                if (dist < minDist) {
                    const push = (minDist - dist) * 0.38;
                    const ux = dx / dist;
                    const uy = dy / dist;
                    a.x -= ux * push;
                    a.y -= uy * push;
                    b.x += ux * push;
                    b.y += uy * push;
                }
            }
        }
    }

    // Compute natural bounding box and gently center the galaxy in virtual world space.
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const s of sim) {
        if (s.x < minX) minX = s.x;
        if (s.x > maxX) maxX = s.x;
        if (s.y < minY) minY = s.y;
        if (s.y > maxY) maxY = s.y;
    }
    const padX = width < 520 ? 84 : 118;
    const padY = 82;
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const targetW = Math.max(width, spanX + padX * 2);
    const targetH = Math.max(stageHeight, spanY + padY * 2);
    const offsetX = targetW / 2 - (minX + maxX) / 2;
    const offsetY = targetH / 2 - (minY + maxY) / 2;

    for (const s of sim) {
        positions.set(s.id, {
            x: s.x + offsetX,
            y: s.y + offsetY,
            cell: s.isBook ? 168 : 148
        });
    }

    return {
        positions,
        width: targetW,
        height: targetH,
        bounds: {
            minX: minX + offsetX - padX * 0.65,
            maxX: maxX + offsetX + padX * 0.65,
            minY: minY + offsetY - padY * 0.65,
            maxY: maxY + offsetY + padY * 0.72
        }
    };
}

// Chronological Narrative Flow Layout (Top-to-Bottom, Left-to-Right reading progression):
// Books flow naturally in reading order (e.g. 1 -> 2 -> 3 -> 4 on row 1, 5 -> 6 -> 7 -> 8 on row 2)
// along a subtle celestial arc, while cross-book bridge concepts settle organically inside the
// corridor between the exact books they link.
function narrativeFlowLayout(nodes, width, stageHeight) {
    const positions = new Map();
    const n = nodes.length;
    if (!n) return { positions, width, height: stageHeight, bounds: null, spineRows: [] };

    const books = nodes.filter(item => item.kind === 'book');
    const themes = nodes.filter(item => item.kind === 'theme');
    const concepts = nodes.filter(item => item.kind !== 'book' && item.kind !== 'theme');

    const orderedBooks = books
        .filter(b => Number.isFinite(b.order))
        .sort((a, b) => String(a.seriesName || '').localeCompare(String(b.seriesName || '')) || (a.order - b.order));
    const otherBooks = books.filter(b => !Number.isFinite(b.order));
    const flowBooks = [...orderedBooks, ...otherBooks];

    const totalBooks = flowBooks.length;
    const cols = totalBooks <= 4 ? Math.max(1, totalBooks)
        : totalBooks <= 8 ? Math.ceil(totalBooks / 2)
            : totalBooks <= 12 ? Math.ceil(totalBooks / 3)
                : 4;
    const rows = Math.max(1, Math.ceil(totalBooks / cols));

    const padX = width < 520 ? 115 : 155;
    const padY = 115;
    const colGap = Math.max(250, Math.min(310, (Math.max(width, 960) - padX * 2) / Math.max(1, cols - 1)));
    const rowGap = concepts.length ? (rows === 2 ? 365 : 310) : 220;

    const gridW = cols > 1 ? (cols - 1) * colGap : 0;
    const gridH = rows > 1 ? (rows - 1) * rowGap : 0;
    const worldW = Math.max(width, gridW + padX * 2);
    const worldH = Math.max(stageHeight, gridH + padY * 2 + (concepts.length ? 90 : 0));
    const startX = (worldW - gridW) / 2;
    const startY = (worldH - gridH) / 2 - (concepts.length && rows === 1 ? 45 : 0);

    const bookHome = new Map();
    const bookSlot = new Map();
    const spineRows = [];

    flowBooks.forEach((b, idx) => {
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        const rowCount = Math.min(cols, totalBooks - row * cols);
        const rowWidth = rowCount > 1 ? (rowCount - 1) * colGap : 0;
        const rowStartX = (worldW - rowWidth) / 2;
        // Subtle organic celestial wave so the progression feels artistic rather than rigid boxes.
        const wave = cols >= 3 ? Math.sin((col / Math.max(1, rowCount - 1)) * Math.PI) * (row % 2 === 0 ? -18 : 18) : 0;
        const x = rowStartX + col * colGap;
        const y = startY + row * rowGap + wave;
        bookHome.set(b.id, { x, y, row, col });
        bookSlot.set(b.bookIndex ?? b.id, { x, y, row, col, id: b.id });
        if (Number.isFinite(b.order)) {
            if (!spineRows[row]) spineRows[row] = [];
            spineRows[row].push({ x, y, order: b.order, id: b.id });
        }
    });

    const rand = seeded(4099 + n * 19);
    const sim = [];
    const byId = new Map();

    for (const b of flowBooks) {
        const h = bookHome.get(b.id);
        const rec = { item: b, id: b.id, isBook: true, isTheme: false, x: h.x, y: h.y, homeX: h.x, homeY: h.y, vx: 0, vy: 0, rx: 108, ry: 66 };
        sim.push(rec);
        byId.set(b.id, rec);
    }

    // Place overarching themes along the thematic river corridor between rows.
    themes.forEach((t, idx) => {
        const linked = [...(t.relatedBookIds || [])].map(bi => bookSlot.get(bi)).filter(Boolean);
        const cx = linked.length
            ? linked.reduce((s, p) => s + p.x, 0) / linked.length
            : startX + ((idx + 0.5) / Math.max(1, themes.length)) * Math.max(240, gridW);
        const cy = rows > 1
            ? startY + (rows - 1) * rowGap * 0.5 + ((idx % 2) * 34 - 17)
            : startY - 90;
        const rec = { item: t, id: t.id, isBook: false, isTheme: true, x: cx, y: cy, homeX: cx, homeY: cy, vx: 0, vy: 0, rx: 86, ry: 48 };
        sim.push(rec);
        byId.set(t.id, rec);
    });

    // Seed concepts at the semantic centroid of their connected books:
    // - Cross-row bridges float directly in the river corridor between the earlier & later book.
    // - Same-row bridges arc cleanly toward the inner corridor so they never cover middle books.
    concepts.forEach((c, idx) => {
        const linked = [];
        for (const bi of (c.relatedBookIds || [])) {
            const sl = bookSlot.get(bi);
            if (sl) linked.push(sl);
        }
        if (!linked.length) {
            for (const tid of c.links.keys()) {
                const sl = bookHome.get(tid);
                if (sl) linked.push(sl);
            }
        }
        let x, y;
        if (linked.length >= 2) {
            x = linked.reduce((s, p) => s + p.x, 0) / linked.length + (rand() - 0.5) * 46;
            y = linked.reduce((s, p) => s + p.y, 0) / linked.length;
            const sameRow = linked.every(p => p.row === linked[0].row);
            if (sameRow) {
                const row = linked[0].row;
                const dir = rows > 1 ? (row === 0 ? 1 : -1) : ((idx % 2 === 0) ? 1 : -1);
                y += dir * (84 + (idx % 3) * 26);
            } else {
                y += (rand() - 0.5) * 52;
            }
        } else if (linked.length === 1) {
            const host = linked[0];
            const dir = rows > 1 ? (host.row === 0 ? 1 : -1) : 1;
            const spread = ((idx % 5) - 2) * 38;
            x = host.x + spread;
            y = host.y + dir * (92 + (idx % 2) * 24);
        } else {
            x = worldW / 2 + (rand() - 0.5) * 220;
            y = worldH / 2 + (rand() - 0.5) * 140;
        }
        const rec = { item: c, id: c.id, isBook: false, isTheme: false, x, y, homeX: x, homeY: y, vx: 0, vy: 0, rx: 78, ry: 44 };
        sim.push(rec);
        byId.set(c.id, rec);
    });

    // Relax concepts gently so every concept stays near its linked books while never colliding with books or labels.
    const edgePairs = [];
    const seen = new Set();
    for (const s of sim) {
        for (const tid of s.item.links.keys()) {
            const t = byId.get(tid);
            if (!t || t === s) continue;
            const key = s.id < t.id ? `${s.id}:${t.id}` : `${t.id}:${s.id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            edgePairs.push([s, t]);
        }
    }

    for (let tick = 0; tick < 130; tick++) {
        const cooling = 1 - (tick / 130) * 0.72;
        for (let i = 0; i < sim.length; i++) {
            const a = sim[i];
            for (let j = i + 1; j < sim.length; j++) {
                const b = sim[j];
                if (a.isBook && b.isBook) continue;
                let dx = b.x - a.x;
                let dy = b.y - a.y;
                // Anisotropic clearance (wide labels need more horizontal breathing room than vertical)
                const gapX = a.rx + b.rx;
                const gapY = a.ry + b.ry;
                const nx = dx / gapX;
                const ny = dy / gapY;
                const nd2 = nx * nx + ny * ny;
                if (nd2 < 1.15) {
                    const nd = Math.sqrt(Math.max(0.001, nd2));
                    const push = (1.15 - nd) * 18 * cooling;
                    const fx = (nx / nd) * push * 1.15;
                    const fy = (ny / nd) * push * 0.92;
                    if (!a.isBook) { a.vx -= fx; a.vy -= fy; }
                    if (!b.isBook) { b.vx += fx; b.vy += fy; }
                }
            }
        }
        for (const [a, b] of edgePairs) {
            if (a.isBook && b.isBook) continue;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const pull = 0.016 * cooling;
            if (!a.isBook) { a.vx += dx * pull; a.vy += dy * pull; }
            if (!b.isBook) { b.vx -= dx * pull; b.vy -= dy * pull; }
        }
        for (const s of sim) {
            if (s.isBook) continue;
            // Soft tether to semantic seed corridor so concepts never drift far from their books
            s.vx += (s.homeX - s.x) * 0.032 * cooling;
            s.vy += (s.homeY - s.y) * 0.038 * cooling;
            s.vx *= 0.78;
            s.vy *= 0.78;
            s.x += Math.max(-24, Math.min(24, s.vx));
            s.y += Math.max(-24, Math.min(24, s.vy));
        }
    }

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const s of sim) {
        if (s.x < minX) minX = s.x;
        if (s.x > maxX) maxX = s.x;
        if (s.y < minY) minY = s.y;
        if (s.y > maxY) maxY = s.y;
    }
    const marginX = width < 520 ? 96 : 138;
    const marginY = 92;
    const targetW = Math.max(width, (maxX - minX) + marginX * 2);
    const targetH = Math.max(stageHeight, (maxY - minY) + marginY * 2);
    const offX = targetW / 2 - (minX + maxX) / 2;
    const offY = targetH / 2 - (minY + maxY) / 2;

    for (const s of sim) {
        positions.set(s.id, { x: s.x + offX, y: s.y + offY, cell: s.isBook ? 176 : 148 });
    }
    const shiftedSpine = spineRows.filter(Boolean).map(row => row.map(pt => ({ ...pt, x: pt.x + offX, y: pt.y + offY })));

    return {
        positions,
        width: targetW,
        height: targetH,
        spineRows: shiftedSpine,
        bounds: {
            minX: minX + offX - marginX * 0.65,
            maxX: maxX + offX + marginX * 0.65,
            minY: minY + offY - marginY * 0.65,
            maxY: maxY + offY + marginY * 0.75
        }
    };
}

// Smooth S-curve ribbon for two-edition parallel comparison mode.
function ribbonEdgeGeometry(a, b) {
    const mx = ((a.x + b.x) / 2).toFixed(1);
    return `M${a.x.toFixed(1)} ${a.y.toFixed(1)} C${mx} ${a.y.toFixed(1)}, ${mx} ${b.y.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
}

const METRO_LANE_COLORS = ['#a78bfa', '#60a5fa', '#34d399', '#fbbf24', '#f472b6', '#22d3ee', '#fb923c', '#818cf8'];

export function mountWikiMap(groups, entries, pick, options = {}) {
    const canvas = el('canvas'), pan = el('pan'), focus = el('focus'), category = el('category'), query = el('query');
    const storyArcs = options?.storyArcs || null;
    const edgeMeta = options?.edgeMeta || null;
    const legend = el('legend');
    const shared = el('shared');
    const sharedLabel = el('shared-label');
    const sharedTextNode = [...sharedLabel.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
    const nameShared = key => { if (sharedTextNode) live(sharedTextNode, 'textContent', () => ' ' + t(key)); };
    const books = count => t('atlas.bookCount', { count }), links = count => t('atlas.linkCount', { count });
    const atlas = entries.some(item => item.kind === 'book');
    const overview = atlas ? overviewNodes(entries) : entries;
    const selection = el('map-selection'), reset = el('map-reset'), open = el('map-open');

    let expanded = null;         // the entry looked at
    let page = 0;                // how many of its ties were seen before those shown
    let gathered = null;         // what stands around it now
    let viewMode = 'all';
    let seedOffset = 0;
    let isPaired = false, pairZoom = 1, worldW = 900, worldH = 560;
    let isMetro = false;
    let metroZoom = 1, metroMost = 1.55;
    let pinnedLaneId = null;
    let selectedStopId = null;
    let restingText = '';
    let found = [];              // what the search found, the closest first
    const layouts = new Map();
    const ties = atlas ? bookTies(entries) : new Map();
    const hasStrong = atlas && entries.filter(entry => entry.kind === 'book').length > 2 && ties.size > 1;
    const shortNames = new Map((storyArcs?.columns || []).map(({ book, shortTitle }) => [book.id, shortTitle]));

    // The ties of an entry that had no room around it.
    let moreBtn = selection.querySelector('.wiki-local-notes-btn');
    if (!moreBtn) {
        moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'wiki-local-notes-btn';
        selection.insertBefore(moreBtn, open);
    }
    moreBtn.hidden = true;

    const hasOrderedBooks = atlas && entries.filter(e => e.kind === 'book' && Number.isFinite(e.order)).length >= 2;
    const hasMetro = !!(atlas && storyArcs?.lanes?.length && storyArcs?.columns?.length >= 2);
    let layoutMode = hasMetro ? 'metro' : hasOrderedBooks ? 'flow' : 'constellation';

    // Floating HUD pinned to .wiki-stage-frame so scrolling or zooming #wiki-pan never drags it off corner.
    const hasThemeNodes = entries.some(e => e.kind === 'theme');
    const stage = pan.closest('.wiki-stage-frame') || pan;
    const hud = document.createElement('div');
    hud.className = 'wiki-canvas-hud';
    hud.innerHTML = `
        <div class="wiki-hud-keys" aria-hidden="true">
            <span class="wiki-key-item" data-kind="book"><i class="wiki-key-book"></i>${t('wikiMap.book')}</span>
            ${hasThemeNodes ? `<span class="wiki-key-item" data-kind="theme"><i class="wiki-key-theme" style="--dot:${color(entries.find(e => e.kind === 'theme').category)}"></i>${t('wikiMap.themeKey')}</span>` : ''}
            <span class="wiki-key-item" data-kind="note"><i class="wiki-key-note"></i>${t('atlas.concept')}</span>
            <span class="wiki-key-item" data-kind="wiki"><i class="wiki-key-wiki"></i>Wiki</span>
        </div>
        <div class="wiki-hud-actions">
            ${(hasMetro || hasOrderedBooks) ? `
                <div class="wiki-layout-switch" role="group" aria-label="${t('wikiMap.layout')}">
                    ${hasMetro ? `<button type="button" class="wiki-layout-btn" data-action="mode-metro" aria-pressed="true" title="${t('wikiMap.lanesTitle')}">${t('wiki.layoutMetro')}</button>` : ''}
                    ${(!hasMetro && hasOrderedBooks) ? `<button type="button" class="wiki-layout-btn" data-action="mode-flow" aria-pressed="true" title="${t('wikiMap.flowTitle')}">${t('wiki.layoutFlow')}</button>` : ''}
                    <button type="button" class="wiki-layout-btn" data-action="mode-constellation" aria-pressed="false" title="${t('wikiMap.networkTitle')}">${t('wiki.layoutConstellation')}</button>
                </div>
            ` : ''}
            <button type="button" class="wiki-hud-btn" data-action="shuffle" title="${t('wikiMap.shuffle')}" aria-label="${t('wikiMap.shuffle')}"${(hasMetro || hasOrderedBooks) ? ' hidden' : ''}>
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 4.5A5.5 5.5 0 1 0 13.5 9"/><path d="M13 1.8v2.9h-2.9"/></svg>
            </button>
            <button type="button" class="wiki-hud-btn" data-action="fit" title="${t('wikiMap.center')}" aria-label="${t('wikiMap.center')}">
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="4.6"/><path d="M8 1.5v3.8M8 10.7v3.8M1.5 8h3.8M10.7 8h3.8"/></svg>
            </button>
            <button type="button" class="wiki-hud-btn is-full" data-action="full">
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/></svg>
                <span></span>
            </button>
        </div>
    `;
    stage.append(hud);
    const viewSwitch = document.createElement('div');
    viewSwitch.className = 'wiki-view-switch';
    viewSwitch.setAttribute('role', 'group');
    viewSwitch.setAttribute('aria-label', t('wikiMap.view'));
    viewSwitch.hidden = true;
    for (const [mode, name] of [['all', 'wikiMap.viewAll'], ['strong', 'wikiMap.viewStrong']]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'wiki-layout-btn';
        button.dataset.action = 'view-' + mode;
        button.textContent = t(name);
        button.title = t(name + 'Title');
        viewSwitch.append(button);
    }
    pan.append(viewSwitch);
    const tieCard = document.createElement('section');
    tieCard.className = 'wiki-tie-card';
    tieCard.tabIndex = -1;
    tieCard.hidden = true;
    tieCard.setAttribute('aria-label', t('wikiMap.tie'));
    pan.append(tieCard);

    function closeTie() {
        if (tieCard.hidden) return;
        tieCard.hidden = true;
        tieCard.replaceChildren();
        net.letGo();
    }

    /** What a tie means, right below its phrase, or above it in the lower half of the map. */
    function openTie(a, b, box) {
        if (!a) { closeTie(); return; }
        const text = options.describeTie?.(edgeMeta?.get(pairKey(a.id, b.id)), look);
        if (!text) return;
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'wiki-tie-close';
        close.textContent = '×';
        close.title = t('common.close');
        close.setAttribute('aria-label', t('common.close'));
        close.onclick = () => { closeTie(); net.view.focus({ preventScroll: true }); };
        tieCard.replaceChildren(close, text);
        const wide = pan.clientWidth, high = pan.clientHeight, width = Math.min(340, wide - 24), below = box.y1 + box.y2 < high;
        Object.assign(tieCard.style, {
            width: width + 'px',
            left: Math.max(12, Math.min(wide - width - 12, (box.x1 + box.x2 - width) / 2)) + 'px',
            top: below ? box.y2 + 8 + 'px' : 'auto',
            bottom: below ? 'auto' : high - box.y1 + 8 + 'px',
            maxHeight: (below ? high - box.y2 : box.y1) - 20 + 'px'
        });
        tieCard.hidden = false;
        tieCard.scrollTop = 0;
        tieCard.focus({ preventScroll: true });
    }

    const net = mountNetwork(pan, {
        tie: openTie,
        hover(item) {
            if (!atlas) return;
            const kind = item && t(item.kind === 'book' ? 'wikiMap.book' : item.kind === 'theme' ? 'wikiMap.theme' : item.kind === 'wiki' ? 'wikiMap.wikiEntry' : 'atlas.concept');
            say(item ? `${item.title} · ${kind} · ${links(item.links.size)}` : restingText);
        },
        focus: item => look(item),
        click(item) { if (atlas) look(item === expanded ? null : item); else pick(item); },
        open(item) { if (atlas) void read(item); else pick(item); },
        zoom(percentage, atStart, atEnd) {
            el('fit').textContent = percent(percentage);
            el('out').disabled = atStart;
            el('in').disabled = atEnd;
        }
    });
    net.view.setAttribute('aria-label', t('wikiMap.networkLabel'));

    // The map over the whole screen. Where the browser gives a page no full screen (iPhone), it fills the window.
    const frame = stage.parentElement;
    const nameFull = () => {
        const text = t(frame.classList.contains('is-full') ? 'wikiMap.leaveFull' : 'wikiMap.full');
        const button = hud.querySelector('[data-action="full"]');
        button.querySelector('span').textContent = text;
        button.title = text;
        button.setAttribute('aria-label', text);
    };
    async function setFull(on) {
        frame.classList.toggle('is-full', on);
        nameFull();
        if (on) await frame.requestFullscreen?.().catch(() => {});
        else if (document.fullscreenElement === frame) await document.exitFullscreen().catch(() => {});
        draw();
    }
    const onFullscreen = () => { if (!document.fullscreenElement && frame.classList.contains('is-full')) void setFull(false); };
    document.addEventListener('fullscreenchange', onFullscreen);
    nameFull();
    /** The text of an entry stands below the map. */
    const read = async entry => {
        if (frame.classList.contains('is-full')) await setFull(false);
        pick(entry);
    };

    const syncLayoutSwitch = () => {
        const metroBtn = hud.querySelector('[data-action="mode-metro"]');
        const flowBtn = hud.querySelector('[data-action="mode-flow"]');
        const starBtn = hud.querySelector('[data-action="mode-constellation"]');
        const shuffleBtn = hud.querySelector('[data-action="shuffle"]');
        const keysEl = hud.querySelector('.wiki-hud-keys');
        hud.classList.toggle('is-metro', isMetro);
        if (metroBtn) metroBtn.setAttribute('aria-pressed', String(layoutMode === 'metro'));
        if (flowBtn) flowBtn.setAttribute('aria-pressed', String(layoutMode === 'flow'));
        if (starBtn) starBtn.setAttribute('aria-pressed', String(layoutMode === 'constellation'));
        if (shuffleBtn) shuffleBtn.hidden = isMetro || (hasOrderedBooks && layoutMode === 'flow');
        if (keysEl) keysEl.hidden = isMetro;
    };

    el('focus-label').hidden = atlas;
    selection.hidden = !atlas;
    canvas.classList.toggle('atlas-canvas', atlas);
    const isShared = type => type === 'shared';
    shared.checked = true;
    sharedLabel.hidden = !entries.some(item => Array.from(item.links.values()).some(isShared));
    if (atlas) nameShared('wikiMap.showShared');
    let selected = entries[0];

    category.replaceChildren(new Option(t('wikiMap.allCategories'), ''));
    legend.replaceChildren();
    groups.forEach((group, i) => {
        category.add(new Option(group.title, i));
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'wiki-legend-chip';
        chip.dataset.category = String(i);
        chip.style.setProperty('--dot', color(i));
        chip.textContent = group.title;
        chip.onclick = () => {
            category.value = category.value === String(i) ? '' : String(i);
            look(null);
        };
        legend.append(chip);
    });

    function syncLegendChips() {
        for (const chip of legend.querySelectorAll('.wiki-legend-chip')) {
            const active = category.value !== '' && chip.dataset.category === category.value;
            chip.setAttribute('aria-pressed', String(active));
        }
    }

    focus.checked = false;
    query.value = '';

    /** What the map shows: the overview, a category or what a search found. */
    function shownEntries(term) {
        const pool = atlas && !term && !category.value ? overview : entries, categoryId = Number(category.value);
        const categoryBooks = atlas && category.value ? groups[categoryId]?.books : null;
        const editionBooks = categoryBooks?.length === 2 && entries[categoryBooks[0]]?.editions?.has(categoryBooks[1]) ? categoryBooks : null;
        found = searchEntries(pool.filter(entry =>
            (!focus.checked || entry === selected || (selected.links.has(entry.id) &&
                (shared.checked || !isShared(selected.links.get(entry.id))))) &&
            (!category.value || entry.category === categoryId ||
                (entry.kind === 'wiki' && editionBooks?.some(id => entry.ownerBookIds.has(id))))), term, entries);
        const shown = found.map(({ entry }) => entry);
        // The text of a book is the names of its concepts, which are results themselves.
        found = term ? found.filter(({ entry, named }) => named || entry.kind !== 'book') : [];
        if (!atlas || !term) return shown;
        const ids = new Set(shown.map(entry => entry.id));
        for (const entry of [...shown]) {
            if (entry.kind !== 'note' && entry.kind !== 'wiki') continue;
            for (const id of entry.relatedBookIds || entry.ownerBookIds || []) {
                const book = entries[id];
                if (!book || ids.has(id) || (category.value && book.category !== categoryId)) continue;
                ids.add(id);
                shown.push(book);
            }
        }
        return shown;
    }

    function say(text) { el('map-name').textContent = text; }

    /** The line above the map: what is looked at, or how to look closer. */
    function describe(neighbors) {
        reset.hidden = open.hidden = !expanded;
        open.textContent = t('wikiMap.toText');
        if (expanded) {
            const bookCount = neighbors.filter(n => n.kind === 'book').length, rest = neighbors.length - bookCount;
            restingText = [expanded.title, bookCount && t('wikiMap.linkedBooks', { count: bookCount }),
                rest && t(expanded.kind === 'book' ? 'atlas.conceptCount' : 'wikiMap.relatedConcepts', { count: rest })].filter(Boolean).join(' · ');
        } else restingText = found.length ? t('wikiMap.closest', { title: found[0].entry.title }) : t('wikiMap.hint');
        say(restingText);
    }

    function draw() {
        if (el('map').hidden || !pan.clientWidth) return;
        syncLegendChips();
        const term = query.value.trim();
        let shown = shownEntries(term);
        // The strong ties are a view of the whole library; a search shows what it found.
        const strongOnly = viewMode === 'strong' && hasStrong && !term;
        const paired = atlas && !expanded && !term && category.value && editionLayout(shown, pan.clientWidth);
        isPaired = !!paired;
        isMetro = !!(hasMetro && !isPaired && !expanded && layoutMode === 'metro' && shown.length);
        if (strongOnly && !isMetro && !isPaired) shown = shown.filter(entry => entry.kind === 'book');

        const neighbors = !expanded ? [] : strongestFirst(expanded, atlas ? expandedAtlasNeighborhood(expanded, entries).slice(1)
            : entries.filter(entry => expanded.links.has(entry.id)), { ties, edgeMeta, isBridge: isCrossBookBridge });
        if (atlas) describe(neighbors);
        moreBtn.hidden = true;

        canvas.replaceChildren();
        canvas.removeAttribute('style');
        pan.classList.toggle('is-comparing', isPaired);
        canvas.classList.toggle('is-comparing', isPaired);
        pan.classList.toggle('is-metro', isMetro);
        canvas.classList.toggle('is-metro', isMetro);
        canvas.classList.toggle('compact-comparison', isPaired && pan.clientWidth < 510);
        hud.classList.toggle('is-paired', isPaired);
        hud.hidden = !shown.length || (isPaired && !frame.classList.contains('is-full'));
        syncLayoutSwitch();
        viewSwitch.hidden = !hasStrong || isMetro || isPaired || !!term || !shown.length;
        for (const button of viewSwitch.children) button.setAttribute('aria-pressed', String(button.dataset.action === 'view-' + viewMode));

        if (!shown.length && !expanded) {
            net.hide();
            el('tally').textContent = t('wikiMap.noEntry');
            return;
        }
        if (isMetro) { net.hide(); renderMetroBoard(shown, pan.clientWidth, term, category.value); return; }
        if (isPaired) { net.hide(); drawEditions(shown, paired); return; }
        pan.scrollLeft = pan.scrollTop = 0;
        const linkCount = drawNetwork(shown, strongOnly);
        if (expanded) gather(neighbors);
        else if (gathered) { gathered = null; net.focus(null); }
        tally(expanded ? [expanded, ...neighbors] : shown, expanded ? neighbors.length : linkCount);
    }

    function tally(shown, linkCount) {
        const count = kind => shown.filter(n => n.kind === kind).length, noteCount = count('note'), wikiCount = count('wiki'), themeCount = count('theme');
        const other = shown.length - count('book') - noteCount - wikiCount - themeCount;
        el('tally').textContent = [
            count('book') && books(count('book')), noteCount && t('atlas.conceptCount', { count: noteCount }),
            themeCount && t('atlas.themeCount', { count: themeCount }), wikiCount && t('atlas.wikiEntryCount', { count: wikiCount }), other && t('atlas.entryCount', { count: other }), links(linkCount)
        ].filter(Boolean).join(' · ');
    }

    const seenAs = item => ({ color: color(item.category), name: shortNames.get(item.id), order: item.kind === 'book' && Number.isFinite(item.order) ? item.order : null });

    /** The free network. Its places are computed once for each set of entries, whatever is looked at afterwards. */
    function drawNetwork(shown, strongOnly) {
        // The key explains only what is on the map.
        for (const key of hud.querySelectorAll('.wiki-key-item')) key.hidden = !shown.some(n => (n.kind || 'note') === key.dataset.kind);
        const ids = new Set(shown.map(item => item.id));
        const strong = atlas && !query.value.trim() ? strongestTies(shared.checked ? ties : bookTies(entries, { shared: false }), shown.filter(item => item.kind === 'book')) : [];
        const strongKeys = new Set(strong.map(tie => tie.key)), drawn = new Set(strongKeys);
        const lines = strong.map(({ from, to, key }) => ({ from, to, strong: true, relation: edgeMeta?.get(key)?.relation || '' }));
        if (!strongOnly) for (const item of shown) for (const [target, type] of item.links) {
            const key = pairKey(item.id, target);
            if (target === item.id || !ids.has(target) || drawn.has(key) || (!shared.checked && isShared(type))) continue;
            drawn.add(key);
            lines.push({ from: item.id, to: target, shared: isShared(type), relation: edgeMeta?.get(key)?.relation || '' });
        }

        const flow = atlas && layoutMode === 'flow' && !strongOnly && shown.filter(e => e.kind === 'book' && Number.isFinite(e.order)).length >= 2;
        const setKey = [flow, strongOnly, seedOffset, ...[...ids].sort((a, b) => a - b)].join();
        if (!layouts.has(setKey)) {
            // Among the books alone only the strong ties pull, so that those they join stand together.
            const nodes = !strongOnly ? shown : shown.map(item => ({ ...item,
                links: new Map(strong.filter(tie => tie.from === item.id || tie.to === item.id).map(tie => [tie.from === item.id ? tie.to : tie.from, 'out'])) }));
            layouts.set(setKey, flow ? narrativeFlowLayout(nodes, 1100, 620) : constellationLayout(nodes, 1100, 620, atlas, seedOffset));
        }
        const { positions, spineRows } = layouts.get(setKey), results = new Map(found.map(result => [result.entry, result]));
        net.show(shown.map(item => ({ item, ...positions.get(item.id), ...seenAs(item), aside: !!results.get(item) && !results.get(item).named && found[0].named })),
            lines, { spineRows, first: found[0]?.entry });
        return lines.length;
    }

    /** What the entry is tied to, around it. What the stage has no room for waits behind a button. */
    function gather(neighbors) {
        const from = page < neighbors.length ? page : 0, around = neighbors.slice(from, from + 25);
        const key = expanded.id + ':' + from;
        if (gathered?.key !== key || gathered.width !== pan.clientWidth || gathered.height !== pan.clientHeight) {
            const fit = net.focus({ item: expanded, ...seenAs(expanded) },
                around.map(item => ({ item, ...seenAs(item), relation: edgeMeta?.get(pairKey(expanded.id, item.id))?.relation || '' })));
            gathered = { key, fit, width: pan.clientWidth, height: pan.clientHeight };
        }
        const next = from + gathered.fit, left = neighbors.length - next;
        moreBtn.hidden = neighbors.length <= gathered.fit;
        moreBtn.textContent = left > 0 ? t('wikiMap.more', { count: left }) : t('wikiMap.strongestAgain');
        moreBtn.onclick = () => { page = left > 0 ? next : 0; draw(); };
    }

    // ---- Two editions of one book, side by side ----
    function scaleEditions() {
        canvas.style.width = worldW * pairZoom + 'px';
        canvas.style.height = worldH * pairZoom + 'px';
        canvas.style.setProperty('--scale', pairZoom);
        el('fit').textContent = percent(Math.round(pairZoom * 100));
        el('out').disabled = pairZoom <= 0.75;
        el('in').disabled = pairZoom >= 2;
    }

    function drawEditions(shown, { positions, height, matches }) {
        worldW = pan.clientWidth;
        worldH = height;
        if (shared.checked) say(restingText = t('wiki.editionSummary', { count: matches }));
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', `0 0 ${worldW} ${worldH}`);
        svg.setAttribute('aria-hidden', 'true');
        canvas.append(svg);
        const lines = [], buttons = new Map();
        const light = id => {
            const near = new Set(id == null ? [] : [id]);
            for (const line of lines) {
                const lit = line.from === id || line.to === id;
                line.path.classList.toggle('is-lit', lit);
                if (lit) near.add(line.from).add(line.to);
            }
            canvas.classList.toggle('has-hover', id != null);
            for (const [own, button] of buttons) {
                button.classList.toggle('is-hovered', own === id);
                button.classList.toggle('is-neighbor', own !== id && near.has(own));
            }
        };
        for (const item of shown) {
            const { x, y, cell, side } = positions.get(item.id);
            for (const [target, type] of item.links) {
                const other = positions.get(target);
                if (target <= item.id || !other || (!shared.checked && isShared(type))) continue;
                const path = document.createElementNS(svgNS, 'path');
                path.setAttribute('d', ribbonEdgeGeometry({ x, y }, other));
                path.dataset.type = type;
                path.style.setProperty('--edge', color(item.category));
                path.classList.toggle('active', side !== other.side);
                svg.append(path);
                lines.push({ path, from: item.id, to: target });
            }
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'wiki-point';
            button.dataset.id = item.id;
            button.dataset.kind = item.kind;
            button.dataset.side = side;
            button.title = item.tooltip || item.title;
            button.setAttribute('aria-label', item.title + ', ' + links(item.links.size));
            // The editions are laid out for the width at hand; percentages let the buttons follow the zoom.
            button.style.left = (x + (side === 'left' ? -1 : 1) * (cell / 2 - 21)) / worldW * 100 + '%';
            button.style.top = y / worldH * 100 + '%';
            button.style.width = cell / worldW * 100 + '%';
            button.style.setProperty('--dot', color(item.category));
            button.style.setProperty('--size', (item.kind === 'book' ? 16 : 10) + 'px');
            const star = document.createElement('span'), label = document.createElement('span');
            star.className = 'wiki-star';
            label.className = 'wiki-label';
            label.textContent = item.title;
            button.append(star, label);
            button.onmouseenter = button.onfocus = () => light(item.id);
            button.onmouseleave = button.onblur = () => light(null);
            button.onclick = () => look(item);
            button.ondblclick = () => read(item);
            canvas.append(button);
            buttons.set(item.id, button);
        }
        scaleEditions();
        tally(shown, lines.length);
    }

    // ---- Metro / Story-Arc Swimlanes Board ----
    // Columns = Books in chronological reading order; Rows = Continuous plot arcs / shared themes.
    // Every event sits strictly inside its own book's column so temporal flow is unmistakable.
    function renderMetroBoard(shown, vw, term, categoryVal) {
        syncLayoutSwitch();

        const shownIds = new Set(shown.map(e => e.id));
        const catId = categoryVal ? Number(categoryVal) : null;

        // Filter lanes & stops by current search / category / spoiler view.
        const filteredLanes = [];
        const activeBookIds = new Set();
        for (const lane of storyArcs.lanes) {
            const laneMatchesTerm = !term || holdsWords(lane.title + ' ' + (lane.summary || ''), term);
            const stops = lane.stops.filter(s => {
                if (!shownIds.has(s.entry.id) && !shownIds.has(s.bookEntry?.id)) return false;
                if (catId != null && s.bookEntry?.category !== catId && s.entry.category !== catId) return false;
                if (!term || laneMatchesTerm) return true;
                return holdsWords(s.entry.title + ' ' + (s.entry.keywords || '') + ' ' + (s.why || ''), term);
            });
            const distinctCols = new Set(stops.map(s => s.col)).size;
            if (distinctCols < 2 && (!term || !stops.length)) continue;
            for (const s of stops) {
                if (s.bookEntry) activeBookIds.add(s.bookEntry.id);
            }
            filteredLanes.push({ ...lane, stops, activeBookCount: distinctCols });
        }

        // Columns: show every book in current view (or only matching category books when category filtered).
        const activeCols = storyArcs.columns.filter(c => {
            if (!shownIds.has(c.book.id)) return false;
            if (catId != null && c.book.category !== catId && !activeBookIds.has(c.book.id)) return false;
            return true;
        });

        if (!activeCols.length || !filteredLanes.length) {
            canvas.style.transform = '';
            canvas.style.width = '100%';
            canvas.style.height = 'auto';
            const empty = document.createElement('div');
            empty.className = 'wiki-metro-empty';
            empty.textContent = t('wikiMap.noLanes', { network: t('wiki.layoutConstellation') });
            canvas.append(empty);
            el('tally').textContent = `${books(activeCols.length)} · ${t('wikiMap.lanes', { count: 0 })}`;
            return;
        }

        const colIdxByOrig = new Map(activeCols.map((c, idx) => [c.col, idx]));
        const headerW = vw < 540 ? 116 : vw < 680 ? 124 : 152;
        // The books share the width of the screen as long as their names can be told apart; more of them move sideways.
        const minColW = vw < 620 ? 128 : 44;
        const maxColW = vw < 620 ? 176 : 240;
        const fitColW = Math.floor((vw - headerW) / activeCols.length);
        const baseColW = Math.max(minColW, Math.min(maxColW, fitColW));
        metroMost = Math.max(1.55, 148 / baseColW);
        const colW = Math.floor(baseColW * metroZoom);
        // A narrow column writes its names in more lines; a very narrow one shows them when the reader points at a stop.
        const isTight = colW < 92, labelLines = colW >= 128 ? 2 : 3;
        const gridW = activeCols.length * colW;
        const boardW = headerW + gridW;
        const labelH = labelLines * 14 + 8;
        const topPad = isTight ? 24 : labelH + 18, botPad = topPad;
        const firstGap = isTight ? 24 : 40;
        const labelGap = isTight ? 24 : labelH + 36;
        const colReqHeight = n => (n <= 1 ? Math.max(94, topPad * 2 + 6) : n === 2 ? topPad + firstGap + botPad : topPad + firstGap + (n - 2) * labelGap + botPad);
        const baseLaneH = colReqHeight(1);

        canvas.style.transform = '';
        canvas.style.width = Math.max(vw, boardW) + 'px';
        canvas.style.height = 'auto';
        el('fit').textContent = percent(Math.round(metroZoom * 100));
        el('out').disabled = metroZoom <= 0.75;
        el('in').disabled = metroZoom >= metroMost;

        restingText = t(isTight ? 'wikiMap.lanesHintTight' : 'wikiMap.lanesHint');
        el('map-name').textContent = restingText;

        const board = document.createElement('div');
        board.className = 'wiki-metro-board' + (isTight ? ' is-tight' : '');
        board.style.setProperty('--metro-head-w', headerW + 'px');
        board.style.setProperty('--metro-col-w', colW + 'px');
        board.style.setProperty('--metro-lines', labelLines);
        board.style.setProperty('--metro-lane-h', baseLaneH + 'px');
        board.style.width = boardW + 'px';

        // 1. Top Book Column Header Row
        const headRow = document.createElement('div');
        headRow.className = 'wiki-metro-head';
        const corner = document.createElement('div');
        corner.className = 'wiki-metro-corner';
        corner.innerHTML = `<strong>${t(storyArcs.authored ? 'wikiMap.plot' : 'wikiMap.themeLine')}</strong><span>${t('wikiMap.lineCount', { count: filteredLanes.length })} · ${books(activeCols.length)}</span>`;
        headRow.append(corner);

        const colsWrap = document.createElement('div');
        colsWrap.className = 'wiki-metro-cols';
        colsWrap.style.width = gridW + 'px';
        activeCols.forEach((col, cIdx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'wiki-metro-col-head';
            btn.style.left = (cIdx * colW) + 'px';
            btn.style.width = colW + 'px';
            btn.style.setProperty('--dot', color(col.book.category));
            btn.title = t('wikiMap.focusBook', { title: col.fullTitle });
            const orb = document.createElement('span');
            orb.className = 'wiki-metro-col-orb';
            orb.textContent = String(col.order ?? '');
            const lbl = document.createElement('span');
            lbl.className = 'wiki-metro-col-title';
            lbl.textContent = col.shortTitle;
            btn.append(orb, lbl);
            btn.onclick = () => look(col.book);
            colsWrap.append(btn);
        });
        headRow.append(colsWrap);
        board.append(headRow);

        // 2. Swimlanes Body with Vertical Column Guides
        const body = document.createElement('div');
        body.className = 'wiki-metro-body';

        const guides = document.createElement('div');
        guides.className = 'wiki-metro-guides';
        guides.setAttribute('aria-hidden', 'true');
        guides.style.left = headerW + 'px';
        guides.style.width = gridW + 'px';
        activeCols.forEach((_, cIdx) => {
            const g = document.createElement('span');
            g.className = 'wiki-metro-guide';
            g.style.left = ((cIdx + 0.5) * colW) + 'px';
            guides.append(g);
        });
        body.append(guides);

        const laneEls = new Map();
        const applyLaneSpotlight = activeId => {
            const target = activeId || pinnedLaneId;
            board.classList.toggle('has-lane-focus', !!target);
            for (const [id, elLane] of laneEls) {
                elLane.classList.toggle('is-lane-active', id === target);
            }
        };

        let totalStops = 0;
        for (const lane of filteredLanes) {
            const laneColor = METRO_LANE_COLORS[lane.colorIndex % METRO_LANE_COLORS.length];
            const laneRow = document.createElement('div');
            laneRow.className = 'wiki-metro-lane';
            laneRow.dataset.laneId = lane.id;
            laneRow.style.setProperty('--lane-color', laneColor);
            laneEls.set(lane.id, laneRow);

            const laneHead = document.createElement('button');
            laneHead.type = 'button';
            laneHead.className = 'wiki-metro-lane-head';
            laneHead.title = lane.summary || lane.title;
            const lTitle = document.createElement('strong');
            lTitle.textContent = lane.title;
            const lMeta = document.createElement('span');
            lMeta.textContent = `${books(lane.activeBookCount)} · ${t('wikiMap.stops', { count: lane.stops.length })}`;
            laneHead.append(lTitle, lMeta);
            laneHead.onmouseenter = () => {
                applyLaneSpotlight(lane.id);
                el('map-name').textContent = `${lane.title}${lane.summary ? ' · ' + lane.summary : ''}`;
            };
            laneHead.onmouseleave = () => {
                applyLaneSpotlight(null);
                el('map-name').textContent = restingText;
            };
            laneHead.onclick = () => {
                pinnedLaneId = pinnedLaneId === lane.id ? null : lane.id;
                applyLaneSpotlight(null);
                if (lane.entry) read(lane.entry);
            };
            laneRow.append(laneHead);

            // Compute coordinates for every stop strictly on its own book column center.
            // Expand lane height automatically whenever a single book column carries 2+ stops
            // so labels stay 100% inside their own lane without ever overlapping neighbor lanes.
            const byCol = new Map();
            const mappedStops = [];
            for (const s of lane.stops) {
                const cIdx = colIdxByOrig.get(s.col);
                if (cIdx == null) continue;
                if (!byCol.has(cIdx)) byCol.set(cIdx, []);
                const item = { ...s, cIdx };
                byCol.get(cIdx).push(item);
                mappedStops.push(item);
            }
            mappedStops.sort((a, b) => a.cIdx - b.cIdx || a.entry.id - b.entry.id);

            const maxInCol = Math.max(1, ...[...byCol.values()].map(arr => arr.length));
            const laneH = colReqHeight(maxInCol);
            const midY = laneH / 2;
            laneRow.style.minHeight = laneH + 'px';

            const track = document.createElement('div');
            track.className = 'wiki-metro-track';
            track.style.width = gridW + 'px';
            track.style.height = laneH + 'px';

            const pts = [];
            let prevPlacedCol = -99;
            let prevLabelBelow = true;
            for (const s of mappedStops) {
                const groupInCol = byCol.get(s.cIdx) || [s];
                const slot = groupInCol.indexOf(s);
                const x = (s.cIdx + 0.5) * colW;
                let y = midY;
                let labelAbove = false;
                if (groupInCol.length > 1) {
                    const offsetY = (laneH - colReqHeight(groupInCol.length)) / 2;
                    y = slot === 0
                        ? offsetY + topPad
                        : offsetY + topPad + firstGap + (slot - 1) * labelGap;
                    labelAbove = slot === 0;
                } else {
                    // Alternate above/below for consecutive adjacent columns so labels never collide.
                    labelAbove = (s.cIdx - prevPlacedCol <= 1) ? prevLabelBelow : false;
                }
                prevPlacedCol = s.cIdx;
                prevLabelBelow = !labelAbove;
                pts.push({ ...s, x, y, labelAbove });
            }

            // SVG Glowing Metro Track + Directional Chevrons
            const svg = document.createElementNS(svgNS, 'svg');
            svg.setAttribute('viewBox', `0 0 ${gridW} ${laneH}`);
            svg.setAttribute('class', 'wiki-metro-svg');
            svg.setAttribute('aria-hidden', 'true');
            for (let i = 1; i < pts.length; i++) {
                const a = pts[i - 1], b = pts[i];
                const seg = document.createElementNS(svgNS, 'path');
                if (Math.abs(a.y - b.y) < 1) {
                    seg.setAttribute('d', `M${a.x.toFixed(1)} ${a.y.toFixed(1)} L${b.x.toFixed(1)} ${b.y.toFixed(1)}`);
                } else {
                    const mx = ((a.x + b.x) / 2).toFixed(1);
                    seg.setAttribute('d', `M${a.x.toFixed(1)} ${a.y.toFixed(1)} C${mx} ${a.y.toFixed(1)}, ${mx} ${b.y.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`);
                }
                seg.setAttribute('class', 'wiki-metro-line');
                svg.append(seg);

                // Subtle directional chevron at midpoint when crossing columns
                if (b.x - a.x >= 44) {
                    const cxm = (a.x + b.x) / 2;
                    const cym = (a.y + b.y) / 2;
                    const chev = document.createElementNS(svgNS, 'path');
                    chev.setAttribute('d', `M${(cxm - 3.5).toFixed(1)} ${(cym - 3.5).toFixed(1)} L${(cxm + 2.5).toFixed(1)} ${cym.toFixed(1)} L${(cxm - 3.5).toFixed(1)} ${(cym + 3.5).toFixed(1)}`);
                    chev.setAttribute('class', 'wiki-metro-chevron');
                    svg.append(chev);
                }
            }
            track.append(svg);

            // Interactive Station Stops
            for (const pt of pts) {
                totalStops++;
                const stopBtn = document.createElement('button');
                stopBtn.type = 'button';
                stopBtn.className = 'wiki-metro-stop ' + (pt.labelAbove ? 'is-above' : 'is-below') + (isTight && gridW - pt.x < 90 ? ' is-last' : '');
                if (selectedStopId === pt.entry.id) stopBtn.classList.add('is-selected');
                stopBtn.dataset.id = String(pt.entry.id);
                stopBtn.style.left = pt.x.toFixed(1) + 'px';
                stopBtn.style.top = pt.y.toFixed(1) + 'px';
                const colMeta = activeCols[pt.cIdx];
                stopBtn.title = `${pt.entry.title} (${colMeta.fullTitle})${pt.why ? '\n' + pt.why : ''}`;

                const dot = document.createElement('span');
                dot.className = 'wiki-metro-dot';
                const lbl = document.createElement('span');
                lbl.className = 'wiki-metro-stop-label';
                const lblText = document.createElement('span');
                lblText.className = 'wiki-metro-stop-text';
                lblText.textContent = pt.entry.title;
                lbl.append(lblText);
                stopBtn.append(dot, lbl);

                stopBtn.onmouseenter = () => {
                    applyLaneSpotlight(lane.id);
                    const info = [`${colMeta.order ? 'K' + colMeta.order : colMeta.shortTitle} · ${pt.entry.title}`];
                    if (pt.relation) info.push(pt.relation);
                    else if (pt.why) info.push(pt.why.slice(0, 110));
                    el('map-name').textContent = info.join(' — ');
                };
                stopBtn.onmouseleave = () => {
                    applyLaneSpotlight(null);
                    el('map-name').textContent = restingText;
                };
                stopBtn.onclick = () => {
                    selectedStopId = pt.entry.id;
                    for (const elS of board.querySelectorAll('.wiki-metro-stop.is-selected')) elS.classList.remove('is-selected');
                    stopBtn.classList.add('is-selected');
                    pinnedLaneId = lane.id;
                    applyLaneSpotlight(null);
                    read(pt.entry);
                };
                track.append(stopBtn);
            }

            laneRow.append(track);
            body.append(laneRow);
        }

        board.append(body);

        if (!storyArcs.authored) {
            const foot = document.createElement('div');
            foot.className = 'wiki-metro-foot';
            foot.textContent = t('wikiMap.autoLanes', { action: t('atlas.updateMap') });
            board.append(foot);
        }

        canvas.append(board);
        applyLaneSpotlight(null);
        el('tally').textContent = `${books(activeCols.length)} · ${t('wikiMap.lanes', { count: filteredLanes.length })} · ${t('wikiMap.stops', { count: totalStops })}`;
    }

    /** Turns the map to an entry, or back to the whole. */
    function highlight(item) {
        closeTie();
        if (item !== expanded) page = 0;
        expanded = item;
        draw();
    }

    /** What the reader does on the map: the text of the entry comes below it at once, without leaving the map. */
    function look(item) {
        highlight(item);
        options.onLook?.(item);
    }

    hud.onclick = event => {
        const action = event.target.closest('[data-action]')?.dataset.action;
        if (action === 'full') setFull(!frame.classList.contains('is-full'));
        if (action === 'fit') {
            if (isMetro) {
                metroZoom = 1;
                pinnedLaneId = null;
                pan.scrollLeft = 0;
                draw();
            } else net.fit();
        }
        if (action === 'shuffle') {
            seedOffset = (seedOffset + 1) % 1000;
            look(null);
        }
        const mode = action?.match(/^mode-(.+)/)?.[1];
        if (mode && (layoutMode !== mode || expanded)) {
            layoutMode = mode;
            pinnedLaneId = null;
            pan.scrollLeft = pan.scrollTop = 0;
            look(null);
        }
    };
    viewSwitch.onclick = event => {
        const mode = event.target.closest('[data-action]')?.dataset.action.replace('view-', '');
        if (!mode || (mode === viewMode && !expanded)) return;
        viewMode = mode;
        look(null);
    };

    reset.onclick = () => look(null);
    open.onclick = () => { if (expanded) read(expanded); };
    el('map').onkeydown = event => {
        if (event.key !== 'Escape') return;
        if (!tieCard.hidden) { closeTie(); net.view.focus({ preventScroll: true }); }
        else if (expanded) look(null);
        else if (frame.classList.contains('is-full')) void setFull(false);
    };

    const step = way => {
        if (isMetro) { metroZoom = Math.min(metroMost, Math.max(0.75, +(metroZoom + way * 0.15 * Math.max(1, metroMost / 1.55)).toFixed(2))); draw(); }
        else if (isPaired) { pairZoom = Math.min(2, Math.max(0.75, pairZoom + way * 0.25)); scaleEditions(); }
        else net.zoom(way > 0 ? 1.3 : 1 / 1.3);
    };
    el('in').onclick = () => step(1);
    el('out').onclick = () => step(-1);
    el('fit').onclick = () => {
        if (isMetro) { metroZoom = 1; pinnedLaneId = null; pan.scrollLeft = 0; draw(); }
        else if (isPaired) { pairZoom = 1; scaleEditions(); }
        else net.fit();
    };
    shared.onchange = focus.onchange = category.onchange = query.oninput = () => look(null);

    let lastWidth = 0;
    const observer = new ResizeObserver(() => {
        const wide = pan.clientWidth !== lastWidth;
        lastWidth = pan.clientWidth;
        if (isMetro || isPaired || expanded || !net.resize()) { if (wide || expanded) draw(); }
    });
    observer.observe(pan);

    return {
        select(entry) {
            if (atlas) {
                if (expanded !== entry) highlight(entry);
                return;
            }
            selected = entry;
            el('focus-label').querySelector('span').textContent = t('wikiMap.onlyAround', { title: entry.title });
            draw();
        },
        dispose() {
            observer.disconnect();
            document.removeEventListener('fullscreenchange', onFullscreen);
            net.dispose();
            hud.remove();
            viewSwitch.remove();
            tieCard.remove();
            moreBtn.hidden = true;
            moreBtn.onclick = null;
            pan.classList.remove('is-comparing', 'is-metro');
            reset.onclick = open.onclick = el('map').onkeydown = null;
            selection.hidden = true;
            el('focus-label').hidden = false;
            nameShared('wiki.showSharedSources');
            canvas.removeAttribute('style');
            canvas.classList.remove('atlas-canvas', 'is-comparing', 'is-metro', 'compact-comparison', 'has-hover');
            shared.onchange = focus.onchange = category.onchange = query.oninput = null;
            el('in').onclick = el('out').onclick = el('fit').onclick = null;
            query.value = '';
            for (const target of [canvas, category, legend, el('focus-label').querySelector('span'), el('tally')]) target.replaceChildren();
        }
    };
}
