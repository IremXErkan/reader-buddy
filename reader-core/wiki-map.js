import { live, t } from '../frontend/src/i18n/index.js';
import { percent } from './wiki-page.js';
import { bookTies, focusBoard, holdsWords, pairBoard, resultBoard, searchEntries, tiesBetween, tiesByBook } from './wiki-map-boards.js';

/** More nodes than these are not drawn at once: their names would cover each other. */
const MOST_DRAWN = 24;
/** So many results a search lists. */
const MOST_LISTED = 60;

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

// Local Obsidian Graph view when focusing a single node:
// - Focusing an ordered Book arranges earlier books on the LEFT, focal book CENTER (or LEFT if Book 1),
//   later books on the RIGHT in ascending reading order, with bridge concepts flowing cleanly between them!
// - Unordered books fall back to a radial constellation with bridge concepts aligned along each ray.
/** The books of one connected circle in reading order, clockwise from the top; null when a circle would mislead. */
function ringLayout(books, ties, width, stageHeight) {
    if (books.length < 3 || books.length > 12) return null;
    const reached = new Set([books[0].id]);
    for (const id of reached) for (const key of ties.keys()) {
        const ends = key.split(':').map(Number);
        if (ends.includes(id)) for (const end of ends) reached.add(end);
    }
    if (books.some(({ id }) => !reached.has(id))) return null;
    const ordered = [...books].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.id - b.id);
    const cx = width / 2, cy = stageHeight / 2, rx = Math.max(130, Math.min(width / 2 - 110, 380)), ry = Math.max(150, stageHeight / 2 - 90);
    const positions = new Map(ordered.map(({ id }, i) => {
        const angle = (i / ordered.length) * 2 * Math.PI - Math.PI / 2;
        return [id, { x: cx + Math.cos(angle) * rx, y: cy - 14 + Math.sin(angle) * ry, cell: 168 }];
    }));
    return { positions, width, height: stageHeight, bounds: { minX: cx - rx - 100, maxX: cx + rx + 100, minY: cy - ry - 44, maxY: cy + ry + 52 } };
}

// Graceful organic Bezier filament connecting two nodes + exact curve midpoint for edge labels.
function curvedEdgeGeometry(a, b, cx, cy, curveSign = 1) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    if (dist < 1) return { d: `M${a.x} ${a.y} L${b.x} ${b.y}`, midX: mx, midY: my };
    const nx = -dy / dist;
    const ny = dx / dist;
    const outX = mx - cx;
    const outY = my - cy;
    const dot = nx * outX + ny * outY;
    const dir = dot === 0 ? curveSign : (dot > 0 ? 1 : -1);
    const bow = Math.min(32, dist * 0.12) * dir;
    const qx = mx + nx * bow;
    const qy = my + ny * bow;
    return {
        d: `M${a.x.toFixed(1)} ${a.y.toFixed(1)} Q${qx.toFixed(1)} ${qy.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`,
        midX: 0.25 * a.x + 0.5 * qx + 0.25 * b.x,
        midY: 0.25 * a.y + 0.5 * qy + 0.25 * b.y
    };
}

// Smooth S-curve ribbon for two-edition parallel comparison mode.
function ribbonEdgeGeometry(a, b) {
    const mx = (a.x + b.x) / 2;
    return {
        d: `M${a.x.toFixed(1)} ${a.y.toFixed(1)} C${mx.toFixed(1)} ${a.y.toFixed(1)}, ${mx.toFixed(1)} ${b.y.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`,
        midX: mx,
        midY: (a.y + b.y) / 2
    };
}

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

    let expanded = null;
    let peer = null;        // the other book, while the ties of two are read
    let ties = new Map();
    let showLocalNotes = false;
    let seedOffset = 0;
    let isPaired = false;
    let isMetro = false;
    let metroZoom = 1;
    const openLanes = new Set();
    let worldW = 900, worldH = 560;
    let worldBounds = null;
    let cam = { x: 0, y: 0, k: 1 };
    let hoveredId = null;
    let activePositions = new Map();
    let activeEdges = [];
    let activeButtons = new Map();
    let activeAdjacency = new Map();
    let activeEntriesById = new Map();
    let baseSelectionText = '';
    let lastTerm = '';
    let tiesOn = false;     // the lines stand for all ties of two books

    // Secondary toggle inside selection bar for revealing single-book local notes in focused book view.
    let localToggleBtn = selection.querySelector('.wiki-local-notes-btn');
    if (!localToggleBtn) {
        localToggleBtn = document.createElement('button');
        localToggleBtn.type = 'button';
        localToggleBtn.className = 'wiki-local-notes-btn';
        localToggleBtn.hidden = true;
        selection.insertBefore(localToggleBtn, open);
    }
    localToggleBtn.onclick = () => {
        showLocalNotes = !showLocalNotes;
        draw(true);
    };

    // Organic spring-damper physics for node sway on pan + rubber-band camera settle.
    const prefersReducedMotion = typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    const sway = new Map(); // nodeId -> { ox, oy, vx, vy, weight, stiff, damp, max }
    let camSpringActive = false;
    let rafId = null;
    let lastTickTs = 0;

    const shortNames = new Map((storyArcs?.columns || []).flatMap(({ book, shortTitle }) => (book && shortTitle ? [[book.id, shortTitle]] : [])));
    const look = {
        color: entry => color(entry.category),
        name: book => shortNames.get(book.id) || book.title,
        meta: (a, b) => edgeMeta?.get(a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`) || {},
        go: entry => highlight(entry),
        pair: (a, b) => highlight(a, b)
    };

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
            <span class="wiki-key-item"><i class="wiki-key-book"></i>${t('wikiMap.book')}</span>
            ${hasThemeNodes ? `<span class="wiki-key-item"><i class="wiki-key-theme"></i>${t('wikiMap.themeKey')}</span>` : ''}
            <span class="wiki-key-item"><i class="wiki-key-note"></i>${t('atlas.concept')}</span>
            <span class="wiki-key-item"><i class="wiki-key-wiki"></i>Wiki</span>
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
            <button type="button" class="wiki-hud-btn is-full" data-action="full">
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/></svg>
                <span></span>
            </button>
        </div>
    `;
    stage.append(hud);

    // The map over the whole screen. Where the browser gives a page no full screen (iPhone), it fills the window.
    const frame = stage.parentElement;
    const nameFull = () => {
        const text = t(frame.classList.contains('is-full') ? 'wikiMap.leaveFull' : 'wikiMap.full');
        hud.querySelector('[data-action="full"] span').textContent = text;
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
        if (shuffleBtn) shuffleBtn.hidden = isMetro || isPaired || (hasOrderedBooks && layoutMode === 'flow');
        if (keysEl) keysEl.hidden = isMetro || tiesOn || isPaired;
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
            expanded = peer = null;
            draw(true);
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

    function labelInvScale(k) {
        // Keep labels crisp ~11–12px on screen as you zoom in so zooming genuinely opens up space!
        return k >= 1
            ? Math.max(0.32, 1 / Math.pow(k, 0.92))
            : Math.min(1.22, 1 / Math.pow(k, 0.55));
    }

    // Pan bounds so the constellation can never be dragged off-screen into empty black space.
    function camLimits(k = cam.k) {
        const vw = pan.clientWidth || 800;
        const vh = pan.clientHeight || 560;
        const b = worldBounds || { minX: 0, maxX: worldW, minY: 0, maxY: worldH };
        const bw = Math.max(120, (b.maxX - b.minX) * k);
        const bh = Math.max(120, (b.maxY - b.minY) * k);
        const keepX = Math.min(vw * 0.55, Math.max(150, bw * 0.52));
        const keepY = Math.min(vh * 0.55, Math.max(120, bh * 0.52));
        const loX = keepX - b.maxX * k;
        const hiX = (vw - keepX) - b.minX * k;
        const loY = keepY - b.maxY * k;
        const hiY = (vh - keepY) - b.minY * k;
        return {
            minX: Math.min(loX, hiX),
            maxX: Math.max(loX, hiX),
            minY: Math.min(loY, hiY),
            maxY: Math.max(loY, hiY)
        };
    }

    function rubberBand(val, min, max) {
        if (val < min) {
            const over = min - val;
            return min - (over * 0.28) / (1 + over / 180);
        }
        if (val > max) {
            const over = val - max;
            return max + (over * 0.28) / (1 + over / 180);
        }
        return val;
    }

    function clampCam(k = cam.k) {
        const lim = camLimits(k);
        cam.x = Math.min(lim.maxX, Math.max(lim.minX, cam.x));
        cam.y = Math.min(lim.maxY, Math.max(lim.minY, cam.y));
    }

    function renderNodeAt(id) {
        const pos = activePositions.get(id);
        const btn = activeButtons.get(id);
        if (!pos || !btn) return;
        const sw = sway.get(id);
        const ox = sw ? sw.ox : 0;
        const oy = sw ? sw.oy : 0;
        btn.style.left = (pos.x + ox).toFixed(2) + 'px';
        btn.style.top = (pos.y + oy).toFixed(2) + 'px';
    }

    function positionEdgeLabel(edgeRec, midX, midY) {
        edgeRec.midX = midX;
        edgeRec.midY = midY;
        if (!edgeRec.labelEl) return;
        const inv = labelInvScale(cam.k);
        const [dx, dy] = (edgeRec.nudge || [0, 0]).map(px => px / Math.max(0.25, cam.k));
        edgeRec.labelEl.setAttribute('transform', `translate(${(midX + dx).toFixed(1)} ${(midY + dy).toFixed(1)}) scale(${inv.toFixed(4)})`);
    }

    function renderAllEdgesWithSway() {
        const cx = worldW / 2;
        const cy = worldH / 2;
        for (const edgeRec of activeEdges) {
            const a = activePositions.get(edgeRec.from);
            const b = activePositions.get(edgeRec.to);
            if (!a || !b) continue;
            const sa = sway.get(edgeRec.from);
            const sb = sway.get(edgeRec.to);
            const pa = sa ? { x: a.x + sa.ox, y: a.y + sa.oy } : a;
            const pb = sb ? { x: b.x + sb.ox, y: b.y + sb.oy } : b;
            const geom = isPaired ? ribbonEdgeGeometry(pa, pb) : curvedEdgeGeometry(pa, pb, cx, cy, edgeRec.sign);
            edgeRec.el.setAttribute('d', geom.d);
            if (edgeRec.labelEl) positionEdgeLabel(edgeRec, geom.midX, geom.midY);
        }
    }

    function impulsePanSway(dxScreen, dyScreen) {
        if (prefersReducedMotion || isPaired || !activeButtons.size) return;
        const invK = 1 / Math.max(0.5, cam.k);
        const wx = Math.max(-42, Math.min(42, dxScreen * invK));
        const wy = Math.max(-42, Math.min(42, dyScreen * invK));
        for (const [id, entry] of activeEntriesById) {
            let st = sway.get(id);
            if (!st) {
                const isHeavy = entry.kind === 'book' || entry.kind === 'theme';
                const phase = ((id * 2654435761) >>> 0) % 100 / 100; // 0..1 deterministic organic variation
                st = {
                    ox: 0, oy: 0, vx: 0, vy: 0,
                    weight: isHeavy ? (0.18 + phase * 0.08) : (0.34 + phase * 0.18),
                    stiff: isHeavy ? (165 + phase * 25) : (120 + phase * 32),
                    damp: isHeavy ? 17 : 13.5,
                    max: isHeavy ? 9 : 16
                };
                sway.set(id, st);
            }
            // Lag softly opposite to camera drag so stars feel suspended on silk threads.
            st.vx += -wx * st.weight * 8.5;
            st.vy += -wy * st.weight * 8.5;
        }
        ensurePhysicsLoop();
    }

    function ensurePhysicsLoop() {
        if (rafId != null || typeof requestAnimationFrame !== 'function') return;
        lastTickTs = performance.now();
        rafId = requestAnimationFrame(tickPhysics);
    }

    function tickPhysics(ts) {
        rafId = null;
        const dt = Math.min(0.032, Math.max(0.004, (ts - lastTickTs) / 1000));
        lastTickTs = ts;
        let moving = false;

        if (camSpringActive && !isPaired) {
            const lim = camLimits(cam.k);
            const tx = Math.min(lim.maxX, Math.max(lim.minX, cam.x));
            const ty = Math.min(lim.maxY, Math.max(lim.minY, cam.y));
            const ex = tx - cam.x;
            const ey = ty - cam.y;
            if (Math.hypot(ex, ey) < 0.4) {
                cam.x = tx;
                cam.y = ty;
                camSpringActive = false;
            } else {
                const factor = 1 - Math.exp(-15 * dt);
                cam.x += ex * factor;
                cam.y += ey * factor;
                moving = true;
            }
            applyCamera();
        }

        if (sway.size && !isPaired) {
            let swayDirty = false;
            for (const [id, st] of sway) {
                if (!activePositions.has(id)) { sway.delete(id); continue; }
                const ax = -st.stiff * st.ox - st.damp * st.vx;
                const ay = -st.stiff * st.oy - st.damp * st.vy;
                st.vx += ax * dt;
                st.vy += ay * dt;
                st.ox = Math.max(-st.max, Math.min(st.max, st.ox + st.vx * dt));
                st.oy = Math.max(-st.max, Math.min(st.max, st.oy + st.vy * dt));
                if (Math.abs(st.ox) < 0.05 && Math.abs(st.oy) < 0.05 && Math.abs(st.vx) < 0.15 && Math.abs(st.vy) < 0.15) {
                    st.ox = 0; st.oy = 0; st.vx = 0; st.vy = 0;
                    renderNodeAt(id);
                    sway.delete(id);
                    swayDirty = true;
                } else {
                    renderNodeAt(id);
                    swayDirty = true;
                    moving = true;
                }
            }
            if (swayDirty) renderAllEdgesWithSway();
        }

        if (moving) rafId = requestAnimationFrame(tickPhysics);
    }

    // Smart Obsidian-style screen-space label decluttering:
    // Guarantees zero overlapping labels at every zoom level. Because label size stays
    // nearly constant on screen while node spacing scales linearly with k, zooming in
    // reliably reveals EVERY star's label cleanly!
    function updateLabelVisibility() {
        if (isPaired || !activeButtons.size) return;
        const k = cam.k;
        const invScale = labelInvScale(k);
        const effScale = k * invScale;
        const hoverNeighbors = hoveredId != null ? (activeAdjacency.get(hoveredId) || new Set()) : null;

        const ordered = [...activeEntriesById.values()].sort((a, b) => {
            const rank = item => {
                if (item.id === hoveredId) return 0;
                if (hoverNeighbors?.has(item.id)) return 2;
                if (item.kind === 'book') return 3;
                if (item.kind === 'theme') return 3.3;
                if (isCrossBookBridge(item)) return 4;
                return 5;
            };
            return rank(a) - rank(b) || b.links.size - a.links.size || a.id - b.id;
        });

        // Only guard against star-core collisions at overview zoom; once zoomed in (k >= 1.25),
        // nodes have real physical room and labels should reveal eagerly.
        const starBoxes = [];
        if (k < 1.25) {
            for (const item of ordered) {
                const pos = activePositions.get(item.id);
                if (!pos) continue;
                const sx = pos.x * k + cam.x;
                const sy = pos.y * k + cam.y;
                const r = (item.kind === 'book' ? 12 : 7) * k + 2;
                starBoxes.push({ id: item.id, x1: sx - r, y1: sy - r, x2: sx + r, y2: sy + r });
            }
        }

        const placed = [];
        for (const item of ordered) {
            const btn = activeButtons.get(item.id);
            const pos = activePositions.get(item.id);
            if (!btn || !pos) continue;

            const isForced = item.id === hoveredId;
            const isHoverNb = !!hoverNeighbors?.has(item.id);
            const isBook = item.kind === 'book' || item.kind === 'theme';

            // Project star position & true screen-space label footprint.
            const sx = pos.x * k + cam.x;
            const sy = pos.y * k + cam.y;
            const fontPx = (isBook ? 12.5 : 11.2) * effScale;
            const maxW = (isBook ? 176 : 146) * effScale;
            const estChars = Math.min(item.title.length, 34);
            const rawW = estChars * fontPx * 0.50;
            const lines = rawW > maxW ? 2 : 1;
            const boxW = Math.min(maxW, Math.max(46, lines > 1 ? maxW : rawW)) + 8;
            const boxH = lines * (fontPx * 1.24) + 4;
            const topY = sy + (isBook ? 14 : 10) * Math.min(1.35, k);

            const box = {
                x1: sx - boxW / 2,
                y1: topY,
                x2: sx + boxW / 2,
                y2: topY + boxH
            };

            if (isForced || k >= 1.75) {
                btn.dataset.label = 'shown';
                placed.push(box);
                continue;
            }
            const hitsLabel = placed.some(p => !(box.x2 < p.x1 || box.x1 > p.x2 || box.y2 < p.y1 || box.y1 > p.y2));
            if (isHoverNb && ((hoverNeighbors?.size || 0) <= 12 || !hitsLabel)) {
                btn.dataset.label = 'shown';
                placed.push(box);
                continue;
            }
            const hitsStar = !isBook && starBoxes.length > 0 && starBoxes.some(s => s.id !== item.id && !(box.x2 < s.x1 || box.x1 > s.x2 || box.y2 < s.y1 || box.y1 > s.y2));
            if (!hitsLabel && (!hitsStar || tiesOn)) {
                btn.dataset.label = 'shown';
                placed.push(box);
            } else {
                btn.dataset.label = 'quiet';
            }
        }
        updateEdgeLabelVisibility(placed);
    }

    function updateEdgeLabelVisibility(nodeLabelBoxes = []) {
        if (isPaired || !activeEdges.length) return;
        const k = cam.k;
        const inv = labelInvScale(k);
        const eff = k * inv;
        const allowPassive = tiesOn || k >= 1.25 || activeEdges.length <= 16;
        const placed = [];
        const overlaps = (box, list) => list.some(p => !(box.x2 < p.x1 || box.x1 > p.x2 || box.y2 < p.y1 || box.y1 > p.y2));
        const slides = [0, -24, 24, -48, 48, -80, 80];

        for (const edgeRec of activeEdges) {
            if (!edgeRec.labelEl) continue;
            const isLit = edgeRec.el.classList.contains('is-lit');
            edgeRec.labelEl.classList.toggle('is-lit', isLit);
            const sx = edgeRec.midX * k + cam.x;
            const baseSy = edgeRec.midY * k + cam.y;
            const w = (edgeRec.labelW * eff) / 2 + (isLit ? 4 : 6);
            const h = 11 * eff + (isLit ? 3 : 4);

            // A label that would cover another slides along its own line, which is straight enough near the middle.
            const a = activePositions.get(edgeRec.from), b = activePositions.get(edgeRec.to), length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
            const boxAt = ([dx, dy]) => ({ x1: sx + dx - w, y1: baseSy + dy - h, x2: sx + dx + w, y2: baseSy + dy + h });
            const free = isLit || allowPassive ? slides.filter(px => Math.abs(px) < length * k * .3)
                .map(px => [(b.x - a.x) / length * px, (b.y - a.y) / length * px])
                .find(nudge => { const box = boxAt(nudge); return !overlaps(box, placed) && !overlaps(box, nodeLabelBoxes); }) : null;
            edgeRec.nudge = free || [0, 0];
            const show = !!free || isLit;
            edgeRec.labelEl.classList.toggle('is-shown', show);
            if (!show) continue;
            positionEdgeLabel(edgeRec, edgeRec.midX, edgeRec.midY);
            placed.push(boxAt(edgeRec.nudge));
        }
    }

    function applyCamera() {
        if (isPaired) {
            canvas.style.transform = '';
            canvas.style.width = worldW * cam.k + 'px';
            canvas.style.height = worldH * cam.k + 'px';
            canvas.style.setProperty('--scale', cam.k);
            el('fit').textContent = percent(Math.round(cam.k * 100));
            el('out').disabled = cam.k <= 0.75;
            el('in').disabled = cam.k >= 2;
            return;
        }
        canvas.style.width = worldW + 'px';
        canvas.style.height = worldH + 'px';
        canvas.style.transform = `translate3d(${cam.x.toFixed(1)}px, ${cam.y.toFixed(1)}px, 0) scale(${cam.k.toFixed(4)})`;
        canvas.style.setProperty('--scale', '1');
        canvas.style.setProperty('--inv-k', labelInvScale(cam.k).toFixed(4));
        const tier = cam.k < 0.65 ? 'far' : cam.k > 1.20 ? 'near' : 'mid';
        canvas.dataset.zoomTier = tier;
        el('fit').textContent = percent(Math.round(cam.k * 100));
        el('out').disabled = cam.k <= 0.45;
        el('in').disabled = cam.k >= 3.2;
        updateLabelVisibility();
    }

    function fitCamera() {
        camSpringActive = false;
        if (isPaired) {
            cam = { x: 0, y: 0, k: 1 };
            applyCamera();
            return;
        }
        const vw = pan.clientWidth || 800;
        const vh = pan.clientHeight || 560;
        if (!worldBounds) {
            cam = { x: (vw - worldW) / 2, y: (vh - worldH) / 2, k: 1 };
            applyCamera();
            return;
        }
        const bw = Math.max(120, worldBounds.maxX - worldBounds.minX);
        const bh = Math.max(120, worldBounds.maxY - worldBounds.minY);
        const k = Math.min(1.18, Math.max(0.48, Math.min((vw - 24) / bw, (vh - 36) / bh)));
        const midX = (worldBounds.minX + worldBounds.maxX) / 2;
        const midY = (worldBounds.minY + worldBounds.maxY) / 2;
        cam = {
            k,
            x: vw / 2 - midX * k,
            y: vh / 2 - midY * k
        };
        clampCam(k);
        applyCamera();
    }

    function zoomAround(nextK, anchorX, anchorY) {
        const minK = isPaired ? 0.75 : 0.45;
        const maxK = isPaired ? 2.0 : 3.2;
        const clamped = Math.min(maxK, Math.max(minK, nextK));
        if (isPaired) {
            cam.k = clamped;
            applyCamera();
            return;
        }
        const ratio = clamped / cam.k;
        cam.x = anchorX - (anchorX - cam.x) * ratio;
        cam.y = anchorY - (anchorY - cam.y) * ratio;
        cam.k = clamped;
        camSpringActive = false;
        clampCam(clamped);
        applyCamera();
    }

    function setHover(nodeId) {
        if (hoveredId === nodeId) return;
        hoveredId = nodeId;
        const has = nodeId != null && activeButtons.has(nodeId);
        canvas.classList.toggle('has-hover', has);
        const neighbors = has ? (activeAdjacency.get(nodeId) || new Set()) : null;

        for (const [id, btn] of activeButtons) {
            const isSelf = has && id === nodeId;
            const isNb = has && neighbors.has(id);
            btn.classList.toggle('is-hovered', isSelf);
            btn.classList.toggle('is-neighbor', isNb);
        }
        for (const edgeRec of activeEdges) {
            const lit = has && (edgeRec.from === nodeId || edgeRec.to === nodeId);
            edgeRec.el.classList.toggle('is-lit', lit);
        }

        updateLabelVisibility();

        if (atlas && !isPaired) {
            const nameEl = el('map-name');
            if (has) {
                const entry = activeEntriesById.get(nodeId);
                if (entry) {
                    const degree = tiesOn ? activeEdges.reduce((n, { from, to, weight }) => n + (from === nodeId || to === nodeId ? weight : 0), 0) : entry.links.size;
                    const kindLabel = t(entry.kind === 'book' ? 'wikiMap.book' : entry.kind === 'theme' ? 'wikiMap.theme' : entry.kind === 'wiki' ? 'wikiMap.wikiEntry' : 'atlas.concept');
                    nameEl.textContent = `${entry.title} · ${kindLabel} · ${links(degree)}`;
                }
            } else {
                nameEl.textContent = baseSelectionText;
            }
        }
    }

    function refreshNodeEdges(nodeId) {
        const cx = worldW / 2;
        const cy = worldH / 2;
        for (const edgeRec of activeEdges) {
            if (edgeRec.from !== nodeId && edgeRec.to !== nodeId) continue;
            const a = activePositions.get(edgeRec.from);
            const b = activePositions.get(edgeRec.to);
            if (!a || !b) continue;
            const geom = isPaired ? ribbonEdgeGeometry(a, b) : curvedEdgeGeometry(a, b, cx, cy, edgeRec.sign);
            edgeRec.el.setAttribute('d', geom.d);
            if (edgeRec.labelEl) positionEdgeLabel(edgeRec, geom.midX, geom.midY);
        }
    }

    function draw(animate = false) {
        if (el('map').hidden || !pan.clientWidth) return;
        hoveredId = null;
        syncLegendChips();
        const term = query.value.trim();
        const pool = atlas && !term && !category.value ? overview : entries;
        sway.clear();
        camSpringActive = false;
        ties = bookTies(entries, { shared: shared.checked });
        let shown, results = [];
        if (expanded) {
            shown = [expanded];
        } else {
            const categoryId = Number(category.value);
            const categoryBooks = atlas && category.value ? groups[categoryId]?.books : null;
            const editionBooks = categoryBooks?.length === 2 && entries[categoryBooks[0]]?.editions?.has(categoryBooks[1])
                ? categoryBooks : null;
            results = searchEntries(pool.filter(entry =>
                (!focus.checked || entry === selected || (selected.links.has(entry.id) &&
                    (shared.checked || !isShared(selected.links.get(entry.id))))) &&
                (!category.value || entry.category === categoryId ||
                    (entry.kind === 'wiki' && editionBooks?.some(id => entry.ownerBookIds.has(id))))), term, entries);
            shown = results.map(({ entry }) => entry);
            if (!term) shown.sort((a, b) => a.id - b.id);
            // The text of a book is the names of its concepts, which are results themselves.
            results = results.filter(({ entry, named }) => named || entry.kind !== 'book');
            if (atlas && term && shown.length) {
                const shownIds = new Set(shown.map(e => e.id));
                const extraBooks = [];
                for (const entry of shown) {
                    if (entry.kind !== 'note' && entry.kind !== 'wiki') continue;
                    for (const bookIdx of (entry.relatedBookIds || entry.ownerBookIds || [])) {
                        const bookEntry = entries[bookIdx];
                        if (!bookEntry || shownIds.has(bookEntry.id)) continue;
                        if (category.value && bookEntry.category !== Number(category.value)) continue;
                        shownIds.add(bookEntry.id);
                        extraBooks.push(bookEntry);
                    }
                }
                if (extraBooks.length) shown = [...shown, ...extraBooks];
            }
        }

        if (atlas) {
            reset.hidden = !expanded;
            open.hidden = !expanded || !!peer;
            localToggleBtn.hidden = true;
            reset.textContent = peer ? '← ' + look.name(expanded) : term ? '← ' + t('wikiMap.results') : t('wiki.overview');
            open.textContent = t(expanded?.kind === 'book' ? 'wikiMap.openBook'
                : expanded?.kind === 'theme' ? 'wikiMap.openTheme'
                    : expanded?.kind === 'note' ? 'wikiMap.openConcept' : 'wiki.openEntry');
            baseSelectionText = peer ? `${look.name(expanded)} ↔ ${look.name(peer)}` : expanded ? expanded.title : t(term ? 'wikiMap.hintFound' : 'wikiMap.hint');
            el('map-name').textContent = baseSelectionText;
        }

        hoveredId = null;
        canvas.replaceChildren();
        canvas.classList.remove('has-hover');
        canvas.classList.toggle('is-revealing', animate === true);

        if (!shown.length || (atlas && term && !expanded && layoutMode !== 'metro' && !results.length)) {
            isPaired = false;
            isMetro = false;
            pan.classList.remove('is-comparing', 'is-metro');
            canvas.classList.remove('is-comparing', 'is-metro');
            hud.hidden = true;
            el('tally').textContent = t('wikiMap.noEntry');
            canvas.style.transform = '';
            canvas.style.height = '120px';
            canvas.style.width = '100%';
            return;
        }

        const center = shown.includes(selected) ? selected : shown[0];
        const vw = pan.clientWidth;
        const paired = atlas && !expanded && !term && category.value && editionLayout(shown, vw);
        isPaired = !!paired;
        const useMetro = !!(hasMetro && !isPaired && !expanded && layoutMode === 'metro');
        // Without a search the network is the books alone; what ties them opens with a click. One or two books need no network.
        const lone = atlas && !isPaired && !useMetro && !expanded && !term ? shown.filter(({ kind }) => kind === 'book') : [];
        const board = expanded ? [expanded, peer] : lone.length === 1 ? lone
            : lone.length === 2 && tiesBetween(ties, ...lone).length ? lone : null;
        tiesOn = lone.length > 1 && !board;
        if (tiesOn) shown = lone;
        const found = shown.length, listed = atlas && !!term && !expanded && !useMetro;
        if (atlas && !isPaired && !useMetro && !listed && found > MOST_DRAWN) {
            shown = [...shown].sort((a, b) => (b.kind === 'book') - (a.kind === 'book') || b.links.size - a.links.size || a.id - b.id).slice(0, MOST_DRAWN);
        }
        isMetro = useMetro || !!board || listed;
        pan.classList.toggle('is-comparing', isPaired);
        canvas.classList.toggle('is-comparing', isPaired);
        pan.classList.toggle('is-metro', isMetro);
        canvas.classList.toggle('is-metro', isMetro);
        canvas.classList.toggle('has-ties', tiesOn);
        canvas.classList.toggle('compact-comparison', isPaired && vw < 510);
        hud.querySelector('.wiki-layout-switch')?.toggleAttribute('hidden', isPaired);
        hud.classList.toggle('is-paired', isPaired);
        if (!isMetro && !isPaired) {
            // Reset any residual scroll from Şeritler / comparison before switching into transform-based pan/zoom.
            pan.scrollLeft = 0;
            pan.scrollTop = 0;
        }

        if (board) {
            renderBoard(...board);
            return;
        }
        if (listed) {
            renderResults(results, term);
            return;
        }
        if (isMetro) {
            renderMetroBoard(shown, vw, term, category.value);
            return;
        }

        if (paired && shared.checked) {
            const name = el('map-name');
            baseSelectionText = t('wiki.editionSummary', { count: paired.matches });
            name.textContent = baseSelectionText;
        }

        // Read here: the board of lanes, which may have stood before, has another height.
        const vh = Math.max(380, pan.clientHeight || 560);
        let layoutResult;
        if (paired) {
            layoutResult = { positions: paired.positions, width: vw, height: paired.height, bounds: null };
        } else if (tiesOn && layoutMode !== 'flow' && (layoutResult = ringLayout(shown, ties, vw, vh))) {
            // the circle is laid out
        } else if (atlas && layoutMode === 'flow' && shown.filter(e => e.kind === 'book' && Number.isFinite(e.order)).length >= 2) {
            layoutResult = narrativeFlowLayout(shown, vw, vh);
        } else {
            const ordered = !atlas && shown.includes(center)
                ? [center, ...shown.filter(e => e !== center)]
                : shown;
            layoutResult = constellationLayout(ordered, vw, vh, atlas, seedOffset);
        }
        syncLayoutSwitch();

        activePositions = layoutResult.positions;
        worldW = layoutResult.width;
        worldH = layoutResult.height;
        worldBounds = layoutResult.bounds || null;
        activeEdges = [];
        activeButtons = new Map();
        activeAdjacency = new Map();
        activeEntriesById = new Map(shown.map(item => [item.id, item]));

        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', `0 0 ${worldW} ${worldH}`);
        svg.setAttribute('aria-hidden', 'true');

        // Subtle luminous glow filter + faint cartographic rings for celestial depth.
        const defs = document.createElementNS(svgNS, 'defs');
        defs.innerHTML = `
            <filter id="wiki-edge-glow" x="-25%" y="-25%" width="150%" height="150%">
                <feGaussianBlur stdDeviation="2.2" result="blur"/>
                <feMerge>
                    <feMergeNode in="blur"/>
                    <feMergeNode in="SourceGraphic"/>
                </feMerge>
            </filter>
        `;
        svg.append(defs);

        const cx = worldW / 2;
        const cy = worldH / 2;
        if (!isPaired && layoutResult.spineRows?.length) {
            const rings = document.createElementNS(svgNS, 'g');
            rings.setAttribute('class', 'wiki-astro-rings');
            for (let r = 0; r < layoutResult.spineRows.length; r++) {
                const row = layoutResult.spineRows[r];
                if (row.length >= 2) {
                    let d = `M${row[0].x.toFixed(1)} ${row[0].y.toFixed(1)}`;
                    for (let i = 1; i < row.length; i++) {
                        const prev = row[i - 1], cur = row[i];
                        const mx = ((prev.x + cur.x) / 2).toFixed(1);
                        const my = ((prev.y + cur.y) / 2 - 14).toFixed(1);
                        d += ` Q${mx} ${my} ${cur.x.toFixed(1)} ${cur.y.toFixed(1)}`;
                    }
                    const spine = document.createElementNS(svgNS, 'path');
                    spine.setAttribute('class', 'wiki-spine');
                    spine.setAttribute('d', d);
                    rings.append(spine);
                }
                const nextRow = layoutResult.spineRows[r + 1];
                if (row.length && nextRow?.length) {
                    const a = row[row.length - 1];
                    const b = nextRow[0];
                    const midY = (a.y + b.y) / 2;
                    const turn = document.createElementNS(svgNS, 'path');
                    turn.setAttribute('class', 'wiki-spine is-turn');
                    turn.setAttribute('d', `M${a.x.toFixed(1)} ${a.y.toFixed(1)} C${a.x.toFixed(1)} ${midY.toFixed(1)}, ${b.x.toFixed(1)} ${midY.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`);
                    rings.append(turn);
                }
            }
            svg.append(rings);
        }

        const edgeGroup = document.createElementNS(svgNS, 'g');
        edgeGroup.setAttribute('class', 'wiki-edges');
        svg.append(edgeGroup);
        const edgeLabelGroup = document.createElementNS(svgNS, 'g');
        edgeLabelGroup.setAttribute('class', 'wiki-edge-labels');
        svg.append(edgeLabelGroup);
        canvas.append(svg);

        const drawnEdges = new Set();
        const gradientIds = new Map();

        const addEdge = (fromItem, targetId, type) => {
            if (!activePositions.has(targetId) || targetId === fromItem.id) return;
            if (!shared.checked && isShared(type)) return;
            const pair = fromItem.id < targetId ? `${fromItem.id}:${targetId}` : `${targetId}:${fromItem.id}`;
            if (drawnEdges.has(pair)) return;
            drawnEdges.add(pair);

            if (!activeAdjacency.has(fromItem.id)) activeAdjacency.set(fromItem.id, new Set());
            if (!activeAdjacency.has(targetId)) activeAdjacency.set(targetId, new Set());
            activeAdjacency.get(fromItem.id).add(targetId);
            activeAdjacency.get(targetId).add(fromItem.id);

            const fromPos = activePositions.get(fromItem.id);
            const otherPos = activePositions.get(targetId);
            const targetEntry = activeEntriesById.get(targetId);
            const sign = ((fromItem.id + targetId) % 2 === 0) ? 1 : -1;
            const edge = document.createElementNS(svgNS, 'path');
            const geom = isPaired
                ? ribbonEdgeGeometry(fromPos, otherPos)
                : curvedEdgeGeometry(fromPos, otherPos, cx, cy, sign);
            edge.setAttribute('d', geom.d);

            const sharedEdge = isShared(type) && type !== 'edition';
            const crossBook = atlas && type !== 'local' && ((fromItem.kind === 'book' && targetEntry?.kind === 'book') ||
                (fromItem.kind !== 'book' && targetEntry && targetEntry.kind !== 'book'));
            edge.dataset.type = type === 'edition' ? 'edition' : type === 'local' ? 'local' : sharedEdge ? 'shared' : crossBook ? 'bridge' : 'direct';
            if (sharedEdge && !tiesOn) edge.setAttribute('stroke-dasharray', '3.5 4.5');
            if (isPaired && fromPos.side !== otherPos.side) edge.classList.add('active');
            if ((!atlas && (fromItem === selected || targetId === selected.id))) edge.classList.add('active');

            const c1 = color(fromItem.category);
            const c2 = targetEntry ? color(targetEntry.category) : c1;
            edge.style.setProperty('--edge', c1);
            if (!isPaired && c1 !== c2) {
                const gKey = `${fromItem.category}-${targetEntry.category}`;
                let gradId = gradientIds.get(gKey);
                if (!gradId) {
                    gradId = `wiki-grad-${gKey}`;
                    gradientIds.set(gKey, gradId);
                    const lg = document.createElementNS(svgNS, 'linearGradient');
                    lg.setAttribute('id', gradId);
                    lg.setAttribute('gradientUnits', 'objectBoundingBox');
                    const s1 = document.createElementNS(svgNS, 'stop');
                    s1.setAttribute('offset', '0%');
                    s1.setAttribute('stop-color', c1);
                    const s2 = document.createElementNS(svgNS, 'stop');
                    s2.setAttribute('offset', '100%');
                    s2.setAttribute('stop-color', c2);
                    lg.append(s1, s2);
                    defs.append(lg);
                }
                edge.dataset.gradient = gradId;
                edge.style.stroke = `url(#${gradId})`;
            }
            edgeGroup.append(edge);
            const meta = edgeMeta?.get(pair);
            const weight = tiesOn ? tiesBetween(ties, fromItem, targetEntry).length : 1;
            const relation = tiesOn ? (weight > 1 ? String(weight) : '') : meta?.relation || '';
            if (tiesOn) {
                edge.style.strokeWidth = (1 + Math.sqrt(weight) * 1.15).toFixed(1) + 'px';
                edge.style.setProperty('--strength', Math.min(.62, .2 + weight * .026).toFixed(2));
            }
            let labelEl = null;
            let labelW = 0;
            if (relation && !isPaired) {
                const shortRel = relation.length > 26 ? relation.slice(0, 25).trimEnd() + '…' : relation;
                labelW = Math.max(tiesOn ? 24 : 36, shortRel.length * 6.2 + 14);
                labelEl = document.createElementNS(svgNS, 'g');
                labelEl.setAttribute('class', 'wiki-edge-label');
                labelEl.style.setProperty('--edge', c1);
                const rect = document.createElementNS(svgNS, 'rect');
                rect.setAttribute('x', (-labelW / 2).toFixed(1));
                rect.setAttribute('y', '-9.5');
                rect.setAttribute('width', labelW.toFixed(1));
                rect.setAttribute('height', '19');
                rect.setAttribute('rx', '9.5');
                const txt = document.createElementNS(svgNS, 'text');
                txt.setAttribute('text-anchor', 'middle');
                txt.setAttribute('dominant-baseline', 'central');
                txt.textContent = shortRel;
                labelEl.append(rect, txt);
                edgeLabelGroup.append(labelEl);
                if (tiesOn) labelEl.onclick = () => look.pair(fromItem, targetEntry);
            }
            const edgeRec = { el: edge, labelEl, labelW, relation, weight, from: fromItem.id, to: targetId, sign, midX: geom.midX, midY: geom.midY };
            if (labelEl) positionEdgeLabel(edgeRec, geom.midX, geom.midY);
            activeEdges.push(edgeRec);
        };

        for (const item of shown) {
            const { x, y, cell, side } = activePositions.get(item.id);
            for (const [target, type] of item.links) {
                if (target <= item.id) continue;
                addEdge(item, target, type);
            }
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'wiki-point';
            button.dataset.id = item.id;
            button.dataset.kind = item.kind || 'article';
            const isBridge = atlas && item.kind !== 'book' && item.links.size > 1;
            if (isBridge) button.dataset.bridge = 'true';
            button.title = (item.tooltip || item.title) + (item.links.size && !tiesOn ? ` (${links(item.links.size)})` : '');
            button.setAttribute('aria-pressed', String(!atlas && item === selected));

            const offset = isPaired ? (side === 'left' ? -1 : 1) * (cell / 2 - 21) : 0;
            const leftPx = x + offset;
            button.style.left = leftPx + 'px';
            button.style.top = y + 'px';
            if (side) button.dataset.side = side;
            if (isPaired) button.style.width = cell + 'px';
            button.style.setProperty('--dot', color(item.category));

            // Organic Obsidian node sizing: scale encodes degree naturally without stamping numbers inside.
            const degree = item.links.size;
            const dotSize = tiesOn
                ? 26
                : item.kind === 'book'
                    ? Math.min(20, Math.max(12, 10.5 + Math.log2(degree + 1) * 1.9))
                    : item.kind === 'wiki'
                        ? Math.min(13, Math.max(8, 7.5 + Math.log2(degree + 1) * 1.4))
                        : Math.min(13, Math.max(6.5, 5.8 + Math.log2(degree + 1) * 1.5));
            button.style.setProperty('--size', dotSize.toFixed(1) + 'px');
            button.setAttribute('aria-label', item.title + ', ' + links(degree));

            const star = document.createElement('span');
            star.className = 'wiki-star';
            star.setAttribute('aria-hidden', 'true');
            if (item.kind === 'book' && Number.isFinite(item.order)) {
                const ord = document.createElement('span');
                ord.className = 'wiki-order';
                ord.textContent = String(item.order);
                star.append(ord);
            }
            const label = document.createElement('span');
            label.className = 'wiki-label';
            label.textContent = tiesOn ? look.name(item) : item.title;
            button.append(star, label);

            button.onmouseenter = () => setHover(item.id);
            button.onmouseleave = () => { if (hoveredId === item.id) setHover(null); };
            button.onfocus = () => setHover(item.id);
            button.onblur = () => { if (hoveredId === item.id) setHover(null); };

            button.onclick = event => {
                if (button.dataset.dragged === '1') {
                    delete button.dataset.dragged;
                    event.preventDefault();
                    return;
                }
                if (atlas) highlight(item);
                else pick(item);
            };
            button.ondblclick = () => {
                if (atlas) read(item);
            };

            canvas.append(button);
            activeButtons.set(item.id, button);
        }

        // The strongest ties name their number first.
        if (tiesOn) activeEdges.sort((a, b) => b.weight - a.weight);
        fitCamera();

        const bookCount = shown.filter(n => n.kind === 'book').length;
        const noteCount = shown.filter(n => n.kind === 'note').length;
        const wikiCount = shown.filter(n => n.kind === 'wiki').length;
        const otherCount = shown.length - bookCount - noteCount - wikiCount;
        const counts = [
            bookCount && books(bookCount),
            noteCount && t('atlas.conceptCount', { count: noteCount }),
            wikiCount && t('atlas.wikiEntryCount', { count: wikiCount }),
            otherCount && t('atlas.entryCount', { count: otherCount }),
            links(tiesOn ? activeEdges.reduce((n, { weight }) => n + weight, 0) : activeEdges.length),
            found > shown.length && t('wikiMap.mostFound', { count: found })
        ];
        el('tally').textContent = counts.filter(Boolean).join(' · ');
    }

    // ---- Metro / Story-Arc Swimlanes Board ----
    // Columns = Books in chronological reading order; Rows = Continuous plot arcs / shared themes.
    // Every event sits strictly inside its own book's column so temporal flow is unmistakable.
    function renderMetroBoard(shown, vw, term, categoryVal) {
        activePositions = new Map();
        activeEdges = [];
        activeButtons = new Map();
        activeAdjacency = new Map();
        activeEntriesById = new Map(shown.map(item => [item.id, item]));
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

        // Those named so come first.
        if (term) filteredLanes.sort((a, b) => holdsWords(b.title, term) - holdsWords(a.title, term));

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

        const headerW = vw < 540 ? 132 : 220;
        // All books fit side by side as long as a column still holds its name.
        const colW = Math.round(Math.max(vw < 540 ? 58 : 68, Math.min(180, Math.floor((vw - headerW - 14) / activeCols.length))) * metroZoom);
        const gridW = activeCols.length * colW;
        const colIdxByOrig = new Map(activeCols.map((c, idx) => [c.col, idx]));

        canvas.style.transform = '';
        canvas.style.width = Math.max(vw - 14, headerW + gridW) + 'px';
        canvas.style.height = 'auto';
        el('fit').textContent = percent(Math.round(metroZoom * 100));
        el('out').disabled = metroZoom <= 0.75;
        el('in').disabled = metroZoom >= 1.55;

        baseSelectionText = t('wikiMap.lanesHint');
        el('map-name').textContent = baseSelectionText;

        const board = document.createElement('div');
        board.className = 'wiki-metro-board';
        board.style.setProperty('--metro-head-w', headerW + 'px');
        board.style.setProperty('--metro-col-w', colW + 'px');

        const headRow = document.createElement('div');
        headRow.className = 'wiki-metro-head';
        const corner = document.createElement('div');
        corner.className = 'wiki-metro-corner';
        corner.innerHTML = `<strong>${t(storyArcs.authored ? 'wikiMap.plot' : 'wikiMap.themeLine')}</strong><span>${t('wikiMap.lineCount', { count: filteredLanes.length })} · ${books(activeCols.length)}</span>`;
        headRow.append(corner);
        for (const col of activeCols) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'wiki-metro-col-head';
            btn.style.setProperty('--dot', color(col.book.category));
            btn.title = t('wikiMap.focusBook', { title: col.fullTitle });
            const orb = document.createElement('span');
            orb.className = 'wiki-metro-col-orb';
            orb.textContent = String(col.order);
            const lbl = document.createElement('span');
            lbl.className = 'wiki-metro-col-title';
            lbl.textContent = col.shortTitle;
            btn.append(orb, lbl);
            btn.onclick = () => highlight(col.book);
            headRow.append(btn);
        }
        board.append(headRow);

        // A search opens what it found, as long as that can be overlooked.
        const found = term && filteredLanes.length <= 4;
        let totalStops = 0;
        filteredLanes.forEach((lane, index) => {
            const stops = lane.stops.filter(({ col }) => colIdxByOrig.has(col));
            totalStops += stops.length;
            const byCol = new Map();
            for (const stop of stops) byCol.set(stop.col, [...(byCol.get(stop.col) || []), stop]);
            const cols = [...byCol.keys()].sort((a, b) => a - b), at = col => (colIdxByOrig.get(col) + .5) * colW;

            const box = document.createElement('section');
            box.className = 'wiki-metro-lane';
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'wiki-metro-row';
            row.title = lane.summary || lane.title;
            const name = document.createElement('span');
            name.className = 'wiki-metro-lane-head';
            const title = document.createElement('strong');
            title.textContent = lane.title;
            const meta = document.createElement('span');
            meta.textContent = `${books(cols.length)} · ${t('wikiMap.stops', { count: stops.length })}`;
            name.append(title, meta);
            const track = document.createElement('span');
            track.className = 'wiki-metro-track';
            track.style.width = gridW + 'px';
            const line = document.createElement('span');
            line.className = 'wiki-metro-line';
            line.style.left = at(cols[0]) + 'px';
            line.style.width = at(cols.at(-1)) - at(cols[0]) + 'px';
            track.append(line);
            for (const col of cols) {
                const dot = document.createElement('span');
                dot.className = 'wiki-metro-dot';
                dot.style.left = at(col) + 'px';
                dot.textContent = String(byCol.get(col).length);
                track.append(dot);
            }
            row.append(name, track);

            const details = document.createElement('div');
            details.className = 'wiki-metro-stops';
            details.style.width = Math.min(vw - 14, headerW + gridW) + 'px';
            const fill = () => {
                if (details.childElementCount) return;
                if (lane.summary) {
                    const summary = document.createElement('p');
                    summary.textContent = lane.summary;
                    details.append(summary);
                }
                for (const col of cols) {
                    const { order, shortTitle } = activeCols[colIdxByOrig.get(col)];
                    const part = document.createElement('div');
                    const heading = document.createElement('h4');
                    heading.textContent = `${order} · ${shortTitle}`;
                    part.append(heading);
                    for (const stop of byCol.get(col)) {
                        const button = document.createElement('button');
                        button.type = 'button';
                        button.className = 'wiki-metro-stop';
                        button.textContent = stop.entry.title;
                        button.title = [stop.relation, stop.why].filter(Boolean).join(' — ') || stop.entry.title;
                        button.onclick = () => read(stop.entry);
                        part.append(button);
                    }
                    details.append(part);
                }
            };
            const show = open => {
                if (open) fill();
                details.hidden = !open;
                row.setAttribute('aria-expanded', String(open));
            };
            // The first one stands open, to show what is behind the others.
            show(openLanes.has(lane.id) || found || (!openLanes.size && !term && index === 0));
            row.onclick = () => {
                const open = details.hidden;
                openLanes[open ? 'add' : 'delete'](lane.id);
                show(open);
            };
            box.append(row, details);
            board.append(box);
        });

        if (!storyArcs.authored) {
            const foot = document.createElement('div');
            foot.className = 'wiki-metro-foot';
            foot.textContent = t('wikiMap.autoLanes', { action: t('atlas.updateMap') });
            board.append(foot);
        }

        canvas.append(board);
        el('tally').textContent = `${books(activeCols.length)} · ${t('wikiMap.lanes', { count: filteredLanes.length })} · ${t('wikiMap.stops', { count: totalStops })}`;
    }

    /** Opens what `item` is tied to, with `other` only the ties of the two; null leads back to the whole map. */
    function highlight(item, other = null) {
        const previous = expanded;
        if (item !== previous) showLocalNotes = false;
        expanded = item;
        peer = other;
        pan.scrollLeft = pan.scrollTop = 0;
        draw(true);
        const back = [...canvas.querySelectorAll('button.wiki-point')].find(b => b.dataset.id === String(previous?.id));
        (item ? reset : back)?.focus({ preventScroll: true });
    }
    const stepBack = () => highlight(peer ? expanded : null);

    /** Room for a board of HTML, which scrolls and has nothing to zoom. */
    function clearForBoard() {
        activePositions = new Map();
        activeEdges = [];
        activeButtons = new Map();
        activeAdjacency = new Map();
        activeEntriesById = new Map();
        syncLayoutSwitch();
        canvas.style.transform = '';
        canvas.style.width = '100%';
        canvas.style.height = 'auto';
        el('fit').textContent = percent(100);
        el('in').disabled = el('out').disabled = true;
    }

    function renderResults(results, term) {
        clearForBoard();
        if (!expanded && term !== lastTerm) pan.scrollTop = 0;
        lastTerm = term;
        const listed = results.slice(0, MOST_LISTED);
        canvas.append(resultBoard(listed, term, new Map(entries.filter(({ kind }) => kind === 'book').map(book => [book.id, book])), {
            ...look, ties: entry => [...entry.links].filter(([id, type]) => type !== 'local' && !entry.ownerBookIds?.has(id) && entries[id]?.kind !== 'theme').length
        }));
        el('tally').textContent = [t('wikiMap.found', { count: results.length }), results.length > listed.length && t('wikiMap.firstOf', { count: listed.length })].filter(Boolean).join(' · ');
    }

    /** The ties of a book or concept, or of two books, as rows. */
    function renderBoard(entry, other) {
        clearForBoard();
        const name = el('map-name');
        if (other) {
            const rows = tiesBetween(ties, entry, other);
            canvas.append(pairBoard(entry, other, rows, look));
            name.textContent = baseSelectionText = `${look.name(entry)} ↔ ${look.name(other)}`;
            el('tally').textContent = `${books(2)} · ${links(rows.length)}`;
            return;
        }
        const groupsOf = tiesByBook(entry, entries, ties), tied = groupsOf.reduce((n, { rows }) => n + rows.length, 0);
        const local = entry.kind === 'book' ? entries.filter(({ id, kind, ownerBookIds }) => kind !== 'book' && kind !== 'theme'
            && entry.links.has(id) && ownerBookIds?.has(entry.id)) : [];
        const showLocal = showLocalNotes || !groupsOf.length;
        canvas.append(focusBoard(entry, groupsOf, look, showLocal ? local : []));
        localToggleBtn.hidden = !local.length || !groupsOf.length;
        localToggleBtn.textContent = showLocal ? t('wikiMap.onlyBridges') : t('wikiMap.localNotes', { count: local.length });
        localToggleBtn.setAttribute('aria-pressed', String(showLocal));
        const across = entry.kind === 'book' ? groupsOf.length : groupsOf.filter(({ book }) => !entry.ownerBookIds?.has(book.id)).length;
        name.textContent = baseSelectionText = [entry.title, across && t('wikiMap.linkedBooks', { count: across }), tied && links(tied)].filter(Boolean).join(' · ');
        el('tally').textContent = [books(groupsOf.length + (entry.kind === 'book')), links(tied)].join(' · ');
    }

    // --- Interactive Obsidian Pointer Engine: Pan canvas, Wheel zoom, Live Node Drag ---
    let pointerState = null;

    const onPointerDown = event => {
        if (isPaired || isMetro || event.button !== 0) return;
        if (event.target.closest('.wiki-canvas-hud, .has-ties .wiki-edge-label')) return;
        const nodeBtn = event.target.closest('button.wiki-point');
        if (nodeBtn) {
            const nodeId = Number(nodeBtn.dataset.id);
            const pos = activePositions.get(nodeId);
            if (!pos) return;
            pointerState = {
                mode: 'node',
                pointerId: event.pointerId,
                nodeId,
                btn: nodeBtn,
                startClientX: event.clientX,
                startClientY: event.clientY,
                originX: pos.x,
                originY: pos.y,
                moved: false,
                captured: false
            };
            return;
        }
        camSpringActive = false;
        pointerState = {
            mode: 'pan',
            pointerId: event.pointerId,
            startClientX: event.clientX,
            startClientY: event.clientY,
            lastClientX: event.clientX,
            lastClientY: event.clientY,
            originCamX: cam.x,
            originCamY: cam.y,
            moved: false,
            captured: false
        };
    };

    const onPointerMove = event => {
        if (!pointerState || pointerState.pointerId !== event.pointerId) return;
        const dx = event.clientX - pointerState.startClientX;
        const dy = event.clientY - pointerState.startClientY;
        if (!pointerState.moved && Math.hypot(dx, dy) > 5) {
            pointerState.moved = true;
            if (!pointerState.captured) {
                try { pan.setPointerCapture(event.pointerId); pointerState.captured = true; } catch {}
            }
            if (pointerState.mode === 'pan') {
                pan.classList.add('is-panning');
            } else if (pointerState.mode === 'node') {
                pointerState.btn.classList.add('is-dragging');
                setHover(pointerState.nodeId);
            }
        }
        if (!pointerState.moved) return;

        if (pointerState.mode === 'pan') {
            const prevCamX = cam.x;
            const prevCamY = cam.y;
            const lim = camLimits(cam.k);
            cam.x = rubberBand(pointerState.originCamX + dx, lim.minX, lim.maxX);
            cam.y = rubberBand(pointerState.originCamY + dy, lim.minY, lim.maxY);
            pointerState.lastClientX = event.clientX;
            pointerState.lastClientY = event.clientY;
            applyCamera();
            impulsePanSway(cam.x - prevCamX, cam.y - prevCamY);
        } else if (pointerState.mode === 'node') {
            const pos = activePositions.get(pointerState.nodeId);
            if (!pos) return;
            const prevX = pos.x;
            const prevY = pos.y;
            pos.x = pointerState.originX + dx / cam.k;
            pos.y = pointerState.originY + dy / cam.k;
            pointerState.btn.style.left = pos.x + 'px';
            pointerState.btn.style.top = pos.y + 'px';

            // Subtle elastic spring tug on direct neighbors so the web feels physically alive.
            const stepX = pos.x - prevX;
            const stepY = pos.y - prevY;
            const neighbors = activeAdjacency.get(pointerState.nodeId);
            if (neighbors) {
                for (const nbId of neighbors) {
                    const nbPos = activePositions.get(nbId);
                    const nbBtn = activeButtons.get(nbId);
                    if (!nbPos || !nbBtn) continue;
                    nbPos.x += stepX * 0.08;
                    nbPos.y += stepY * 0.08;
                    nbBtn.style.left = nbPos.x + 'px';
                    nbBtn.style.top = nbPos.y + 'px';
                    refreshNodeEdges(nbId);
                }
            }
            refreshNodeEdges(pointerState.nodeId);
        }
    };

    const endPointer = event => {
        if (!pointerState || pointerState.pointerId !== event.pointerId) return;
        const st = pointerState;
        pointerState = null;
        pan.classList.remove('is-panning');
        if (st.captured) {
            try { pan.releasePointerCapture(event.pointerId); } catch {}
        }
        if (st.mode === 'node') {
            st.btn.classList.remove('is-dragging');
            if (st.moved) {
                st.btn.dataset.dragged = '1';
                updateLabelVisibility();
            }
        } else if (st.mode === 'pan') {
            if (st.moved) {
                const lim = camLimits(cam.k);
                if (cam.x < lim.minX || cam.x > lim.maxX || cam.y < lim.minY || cam.y > lim.maxY) {
                    camSpringActive = true;
                    ensurePhysicsLoop();
                }
            }
        }
    };

    const onWheel = event => {
        if (isPaired || isMetro) return;
        if (!activeButtons.size) return;
        event.preventDefault();
        const rect = pan.getBoundingClientRect();
        const anchorX = event.clientX - rect.left;
        const anchorY = event.clientY - rect.top;
        const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
        zoomAround(cam.k * factor, anchorX, anchorY);
    };

    hud.onclick = event => {
        const btn = event.target.closest('[data-action]');
        if (!btn) return;
        if (btn.dataset.action === 'full') setFull(!frame.classList.contains('is-full'));
        if (btn.dataset.action === 'shuffle') {
            seedOffset = (seedOffset + 1) % 1000;
            draw(true);
        }
        if (btn.dataset.action === 'mode-metro' && (layoutMode !== 'metro' || expanded)) {
            layoutMode = 'metro';
            expanded = peer = null;
            pan.scrollLeft = 0;
            pan.scrollTop = 0;
            draw(true);
        }
        if (btn.dataset.action === 'mode-flow' && (layoutMode !== 'flow' || expanded)) {
            layoutMode = 'flow';
            expanded = peer = null;
            pan.scrollLeft = 0;
            pan.scrollTop = 0;
            draw(true);
        }
        if (btn.dataset.action === 'mode-constellation' && (layoutMode !== 'constellation' || expanded)) {
            layoutMode = 'constellation';
            expanded = peer = null;
            pan.scrollLeft = 0;
            pan.scrollTop = 0;
            draw(true);
        }
    };

    pan.addEventListener('pointerdown', onPointerDown);
    pan.addEventListener('pointermove', onPointerMove);
    pan.addEventListener('pointerup', endPointer);
    pan.addEventListener('pointercancel', endPointer);
    pan.addEventListener('wheel', onWheel, { passive: false });

    reset.onclick = stepBack;
    open.onclick = () => { if (expanded) read(expanded); };
    el('map').onkeydown = event => {
        if (event.key !== 'Escape') return;
        if (expanded) stepBack();
        else if (frame.classList.contains('is-full')) void setFull(false);
    };

    const centerZoom = next => {
        const vw = pan.clientWidth || 800;
        const vh = pan.clientHeight || 560;
        zoomAround(next, vw / 2, vh / 2);
    };
    el('in').onclick = () => {
        if (isMetro) { metroZoom = Math.min(1.55, +(metroZoom + 0.15).toFixed(2)); draw(); return; }
        centerZoom(cam.k + 0.25);
    };
    el('out').onclick = () => {
        if (isMetro) { metroZoom = Math.max(0.75, +(metroZoom - 0.15).toFixed(2)); draw(); return; }
        centerZoom(cam.k - 0.25);
    };
    el('fit').onclick = () => {
        if (isMetro) { metroZoom = 1; pan.scrollLeft = 0; draw(); return; }
        fitCamera();
    };
    shared.onchange = focus.onchange = category.onchange = query.oninput = () => { expanded = peer = null; draw(); };

    let lastWidth = 0;
    const observer = new ResizeObserver(() => {
        if (pan.clientWidth === lastWidth) return;
        lastWidth = pan.clientWidth;
        draw();
    });
    observer.observe(pan);

    return {
        select(entry) {
            if (atlas) {
                if (expanded !== entry || peer) highlight(entry);
                return;
            }
            selected = entry;
            el('focus-label').querySelector('span').textContent = t('wikiMap.onlyAround', { title: entry.title });
            draw();
        },
        dispose() {
            if (rafId != null && typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            sway.clear();
            camSpringActive = false;
            observer.disconnect();
            document.removeEventListener('fullscreenchange', onFullscreen);
            pan.removeEventListener('pointerdown', onPointerDown);
            pan.removeEventListener('pointermove', onPointerMove);
            pan.removeEventListener('pointerup', endPointer);
            pan.removeEventListener('pointercancel', endPointer);
            pan.removeEventListener('wheel', onWheel);
            hud.remove();
            localToggleBtn.hidden = true;
            localToggleBtn.onclick = null;
            pan.classList.remove('is-panning', 'is-comparing', 'is-metro');
            reset.onclick = open.onclick = el('map').onkeydown = null;
            selection.hidden = true;
            el('focus-label').hidden = false;
            nameShared('wiki.showSharedSources');
            canvas.style.transform = '';
            delete canvas.dataset.zoomTier;
            canvas.classList.remove('is-revealing', 'has-ties', 'atlas-canvas', 'is-comparing', 'is-metro', 'compact-comparison', 'has-hover');
            shared.onchange = focus.onchange = category.onchange = query.oninput = null;
            el('in').onclick = el('out').onclick = el('fit').onclick = null;
            query.value = '';
            for (const target of [canvas, category, legend, el('focus-label').querySelector('span'), el('tally')]) target.replaceChildren();
        }
    };
}
