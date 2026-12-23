// The free network of the map, drawn on one canvas. Nothing moves by itself: a node glides only when it is taken a closer
// look at, and frames are drawn only while something changes, so a map of a thousand nodes stays smooth.

const INK = '#eeeae0', VOID = '#0a0e0d', FONT = "'Inter', system-ui, sans-serif";
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const ease = t => 1 - (1 - t) ** 4;
const MOST_ZOOM = 10;                   // how many times closer than the whole map one can come
const FOCUS_ZOOM = Math.log(1.3);       // how far one zooms in on a node, past that, before the map turns to it
const LEAVE_ZOOM = Math.log(1.15);
const NARROW = 620;                     // a stage of a phone: smaller nodes, narrower names, room for the buttons on top
const HUD = 58;                         // the buttons at the foot of the map

/** Places for `count` nodes around the middle of a stage, all inside it and far enough apart for their names. Fewer come
 *  back when the stage has no room for more. */
export function ringSlots(width, height, count) {
    const cx = width / 2, narrow = width < NARROW, top = narrow ? 82 : 34, bottom = height - HUD - 46, cy = (top + bottom) / 2;
    const rx = Math.max(60, width / 2 - (narrow ? 56 : 84)), ry = Math.max(60, (bottom - top) / 2);
    // Names are wide and low: two neighbours on a ring need more room side by side than one above the other.
    const ring = scale => {
        const steps = 720, at = [0];
        for (let i = 1; i <= steps; i++) {
            const [a, b] = [i - 1, i].map(step => step / steps * Math.PI * 2 - Math.PI / 2);       // from the top
            at.push(at[i - 1] + Math.hypot((Math.cos(b) - Math.cos(a)) * rx * scale / (narrow ? 112 : 148), (Math.sin(b) - Math.sin(a)) * ry * scale / 78));
        }
        return { scale, at, room: Math.floor(at[steps]) };
    };
    const outer = ring(1), inner = ring(.54), hasInner = rx * .54 >= 165 && ry * .54 >= 84;
    const fit = Math.min(count, outer.room + (hasInner ? inner.room : 0));
    const inside = !hasInner || fit <= Math.min(9, outer.room) ? 0
        : clamp(Math.round(fit * inner.room / (inner.room + outer.room)), fit - outer.room, inner.room);
    const place = ({ scale, at }, n, shift) => Array.from({ length: n }, (_, i) => {
        const want = ((i + shift) / n % 1) * at.at(-1);
        const angle = at.findIndex(d => d >= want) / (at.length - 1) * Math.PI * 2 - Math.PI / 2;
        return { x: cx + Math.cos(angle) * rx * scale, y: cy + Math.sin(angle) * ry * scale, angle: Math.atan2(Math.sin(angle), Math.cos(angle)) };
    });
    return { center: { x: cx, y: cy }, slots: [...place(outer, fit - inside, fit - inside === 2 ? .25 : 0), ...place(inner, inside, .5)] };
}

/** Gives each node the place that lies in the direction it comes from, so that they do not cross on their way. */
export function assignSlots(angles, slots) {
    const known = angles.map((angle, i) => ({ i, angle })).sort((a, b) => (a.angle ?? 9) - (b.angle ?? 9) || a.i - b.i);
    const places = [...slots].sort((a, b) => a.angle - b.angle), n = places.length;
    let best = 0, least = Infinity;
    for (let shift = 0; shift < n; shift++) {
        let sum = 0;
        known.forEach(({ angle }, k) => { if (angle != null) sum += 1 - Math.cos(angle - places[(k + shift) % n].angle); });
        if (sum < least - 1e-9) { least = sum; best = shift; }
    }
    const out = [];
    known.forEach(({ i }, k) => { out[i] = places[(k + best) % n]; });
    return out;
}

/** The network inside `host`. `on` = { hover(item), focus(item|null), open(item), click(item), tie(a, b, box) and tie(null) once the map moves, zoom(percent, atStart, atEnd) }. */
export function mountNetwork(host, on) {
    const view = document.createElement('canvas');
    view.className = 'wiki-net';
    view.tabIndex = 0;
    view.setAttribute('role', 'application');
    host.append(view);
    const ctx = view.getContext('2d'), still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const glows = new Map(), wrapped = new Map(), widths = new Map();
    let W = 0, H = 0, cam = { x: 0, y: 0, k: 1 }, fitK = 1;
    let nodes = [], byId = new Map(), edges = [], spine = [], bounds = null, scale = { sx: 1, sy: 1 }, setKey = '', paths = [], crowded = false;
    let focus = null, members = [], camBefore = null;         // the node looked at, and what is gathered around it
    let hover = null, lit = null, dim = 0, closest = null;
    let move = null, camMove = null, raf = 0, last = 0;       // the running glide, that of the camera
    let phrases = [], asked = null, pointed = null;           // the phrases on screen, the tie whose text is open, the one under the pointer
    let boxes = [], push = { node: null, sum: 0, at: 0 }, motion = { at: 0, asks: false }, quietUntil = 0;

    const far = () => cam.k / fitK;
    const home = n => ({ x: n.hx * cam.k + cam.x, y: n.hy * cam.k + cam.y });
    const glide = () => move ? ease(clamp((last - move.start) / move.time, 0, 1)) : 1;

    function sizeOf(n) {
        const full = (n.kind === 'book' ? 10 + Math.min(4, Math.log2(n.degree + 1) * .5) : n.kind === 'theme' ? 7
            : 3.6 + Math.min(3, Math.log2(n.degree + 1) * .6)) * (W < NARROW ? (focus ? .85 : n.kind === 'theme' ? .5 : .7) : 1);
        if (n === focus) return Math.max(15, full * 1.3);
        if (n.member || n.kind === 'book' || n.kind === 'theme') return full;
        return full * Math.min(1, Math.max(.42, Math.min(1, Math.sqrt(110 / nodes.length))) * Math.sqrt(far()));
    }

    /** Where a node stands now, how large and how visible it is. */
    function place(n, e, back) {
        const own = home(n);
        if (n.glide) {
            const to = n.glide.to || own;
            n.x = n.glide.from.x + (to.x - n.glide.from.x) * e;
            n.y = n.glide.from.y + (to.y - n.glide.from.y) * e;
            n.r = n.glide.from.r + (sizeOf(n) - n.glide.from.r) * e;
            n.alpha = n.glide.from.alpha + ((n.member ? 1 : n.extra ? 0 : back) - n.glide.from.alpha) * e;
        } else {
            n.x = own.x; n.y = own.y; n.r = sizeOf(n); n.alpha = back;
        }
    }

    const wake = () => { if (!raf) { raf = requestAnimationFrame(frame); } };

    function frame(now) {
        raf = 0;
        const step = Math.min(50, now - last || 16);
        last = now;
        if (camMove) {
            const e = ease(clamp((now - camMove.start) / camMove.time, 0, 1));
            for (const key of ['x', 'y', 'k']) cam[key] = camMove.from[key] + (camMove.to[key] - camMove.from[key]) * e;
            if (e >= 1) camMove = null;
        }
        const wanted = hover ? 1 : 0;
        dim += (wanted - dim) * (still ? 1 : 1 - Math.exp(-step / 55));
        if (Math.abs(wanted - dim) < .01) { dim = wanted; if (!hover) lit = null; }
        paint();
        if (move && now - move.start >= move.time) {
            move = null;
            for (const n of nodes) if (n.glide && !n.glide.to) n.glide = null;
            if (nodes.some(n => n.extra && !n.member)) { nodes = nodes.filter(n => !n.extra || n.member); byId = new Map(nodes.map(n => [n.id, n])); }
            paint();
        }
        if (move || camMove || dim !== wanted) wake();
    }

    // ---- Drawing ----
    function glow(color, x, y, r, alpha) {
        if (!glows.has(color)) {
            const dot = document.createElement('canvas'), c = dot.getContext('2d');
            dot.width = dot.height = 64;
            const g = c.createRadialGradient(32, 32, 0, 32, 32, 32);
            g.addColorStop(0, color); g.addColorStop(.35, color + '66'); g.addColorStop(1, color + '00');
            c.fillStyle = g; c.fillRect(0, 0, 64, 64);
            glows.set(color, dot);
        }
        ctx.globalAlpha = alpha;
        ctx.drawImage(glows.get(color), x - r, y - r, r * 2, r * 2);
    }

    function wide(text, font) {
        const key = font + text;
        if (!widths.has(key)) { ctx.font = font; widths.set(key, ctx.measureText(text).width); }
        return widths.get(key);
    }

    /** The lines of a name, at most `most`, none wider than `room`. */
    function lines(text, font, room, most) {
        const key = `${font}|${room}|${most}|${text}`;
        if (wrapped.has(key)) return wrapped.get(key);
        const out = [''];
        for (const word of text.split(/\s+/)) {
            const next = out.at(-1) ? out.at(-1) + ' ' + word : word;
            if (!out.at(-1) || wide(next, font) <= room) out[out.length - 1] = next;
            else out.push(word);
        }
        if (out.length > most) { out.length = most; out[most - 1] += '…'; }
        for (let i = 0; i < out.length; i++) while (out[i].length > 2 && wide(out[i], font) > room) out[i] = out[i].replace(/.…?$/u, '') + '…';
        wrapped.set(key, out);
        return out;
    }

    const bend = (a, b, sign) => {
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, bow = Math.min(26, d * .1) * sign;
        return { x: (a.x + b.x) / 2 - dy / d * bow, y: (a.y + b.y) / 2 + dx / d * bow };
    };
    const along = (a, q, b, t) => ({ x: (1 - t) ** 2 * a.x + 2 * t * (1 - t) * q.x + t * t * b.x, y: (1 - t) ** 2 * a.y + 2 * t * (1 - t) * q.y + t * t * b.y });

    /** All quiet lines, one path for each colour, in the measures of the map: the camera moves them without drawing anew. */
    function buildPaths() {
        const groups = new Map();
        for (const e of edges) {
            if (e.strong) continue;
            const color = e.a.color === e.b.color ? e.a.color : '#8aa8a0', key = color + (e.shared ? 's' : '');
            if (!groups.has(key)) groups.set(key, { color, shared: e.shared, path: new Path2D() });
            const a = { x: e.a.hx, y: e.a.hy }, b = { x: e.b.hx, y: e.b.hy }, q = bend(a, b, e.sign), { path } = groups.get(key);
            path.moveTo(a.x, a.y); path.quadraticCurveTo(q.x, q.y, b.x, b.y);
        }
        paths = [...groups.values()];
    }

    function drawEdge(e, alpha, width) {
        const { a, b } = e, q = bend(a, b, e.sign);
        let paintWith = a.color;
        if (a.color !== b.color) {
            paintWith = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
            paintWith.addColorStop(0, a.color); paintWith.addColorStop(1, b.color);
        }
        ctx.strokeStyle = paintWith;
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.quadraticCurveTo(q.x, q.y, b.x, b.y);
        ctx.globalAlpha = alpha * .16; ctx.lineWidth = width * 4; ctx.stroke();
        ctx.globalAlpha = alpha; ctx.lineWidth = width; ctx.stroke();
    }

    function drawNode(n, alpha, up) {
        if (alpha < .01 || n.x < -40 || n.y < -40 || n.x > W + 40 || n.y > H + 40) return;
        const r = n.r * (up ? 1.18 : 1), big = n.kind === 'book' || n.kind === 'theme';
        if (big || up || n.member || !crowded) glow(n.color, n.x, n.y, r * (up ? 3.2 : 2.5), alpha * (up ? .75 : .42));
        ctx.globalAlpha = alpha;
        if (n.kind === 'wiki') {
            const d = r * 1.2;
            ctx.beginPath(); ctx.moveTo(n.x, n.y - d); ctx.lineTo(n.x + d, n.y); ctx.lineTo(n.x, n.y + d); ctx.lineTo(n.x - d, n.y); ctx.closePath();
            ctx.fillStyle = up ? n.color : VOID; ctx.fill();
            ctx.strokeStyle = n.color; ctx.lineWidth = Math.min(1.5, r * .4); ctx.stroke();
        } else {
            const disc = (radius, color) => { ctx.beginPath(); ctx.arc(n.x, n.y, radius, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill(); };
            if (big || n.member) {
                disc(r + (big ? 4.6 : 3), n.color); ctx.globalAlpha = alpha * .62; disc(r + (big ? 4.6 : 3), VOID);
                ctx.globalAlpha = alpha; disc(r + (big ? 3.4 : 2), VOID);
            }
            disc(r, n.color);
            if (n.order != null) {
                ctx.fillStyle = '#0d1413'; ctx.font = `800 ${Math.round(r)}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
                ctx.fillText(n.order, n.x, n.y + .5);
            }
        }
        if (n === closest || (n === focus && view.matches(':focus-visible'))) {
            ctx.beginPath(); ctx.arc(n.x, n.y, r + 7, 0, Math.PI * 2); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
        }
    }

    const hits = (box, list) => list.some(p => box.x1 < p.x2 && box.x2 > p.x1 && box.y1 < p.y2 && box.y2 > p.y1);

    function drawName(n, taken, { strong, must, alpha, full }) {
        const big = n.kind === 'book' || n.kind === 'theme' || n === focus, narrow = W < NARROW, size = (n === focus ? 14 : big ? 12.5 : 11.5) - narrow;
        const font = `${strong || big ? 600 : 500} ${size}px ${FONT}`, high = size * 1.28;
        const rows = lines(full ? n.title : n.name, font, full ? 210 : narrow ? 104 : big ? 150 : 128, full ? 3 : 2), wideest = Math.max(...rows.map(row => wide(row, font)));
        const w = wideest / 2 + 4, h = rows.length * high + 3, gap = n.r + (big ? 7 : 5);
        const at = [[0, gap], [0, -gap - h], [gap + w, -h / 2], [-gap - w, -h / 2]]
            .map(([dx, dy], side) => ({ side, x1: n.x + dx - w, x2: n.x + dx + w, y1: n.y + dy, y2: n.y + dy + h }));
        // A name keeps its side while the map moves; around a node the places are fixed, and so is the best side.
        if (n.side && !focus) at.sort((p, q) => (q.side === n.side) - (p.side === n.side));
        const inside = box => box.x1 > 2 && box.x2 < W - 2 && box.y1 > 2 && box.y2 < H - 2;
        const box = at.find(b => inside(b) && !hits(b, taken)) || (must && (at.find(inside) || at[0]));
        if (!box) return false;
        n.side = box.side;
        taken.push(box);
        boxes.push({ ...box, n });
        const x = (box.x1 + box.x2) / 2;
        ctx.font = font; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.lineJoin = 'round';
        ctx.strokeStyle = VOID; ctx.lineWidth = 4; ctx.fillStyle = strong ? '#fff' : INK;
        rows.forEach((row, i) => {
            ctx.globalAlpha = alpha * .92; ctx.strokeText(row, x, box.y1 + 2 + i * high);
            ctx.globalAlpha = alpha; ctx.fillText(row, x, box.y1 + 2 + i * high);
        });
        return true;
    }

    const sameTie = (a, b) => !!a && !!b && (a.a.id === b.a.id && a.b.id === b.b.id || a.a.id === b.b.id && a.b.id === b.a.id);

    /** The phrase of a tie on its own line, at the first spot that covers nothing. */
    function drawPhrase(e, taken, alpha, must) {
        if (!e.relation || alpha < .02) return;
        const font = `500 10.5px ${FONT}`, text = lines(e.relation, font, 190, 1)[0], w = wide(text, font) / 2 + 8, q = bend(e.a, e.b, e.sign);
        const at = t => { const p = along(e.a, q, e.b, t); return { x1: p.x - w, x2: p.x + w, y1: p.y - 9.5, y2: p.y + 9.5 }; };
        const box = [.5, .57, .43, .64, .36, .71, .78, .29, .84].map(at).find(b => !hits(b, taken) && b.x1 > 0 && b.x2 < W && b.y1 > 0 && b.y2 < H - 6) || (must && at(.5));
        if (!box) return;
        taken.push(box);
        phrases.push({ ...box, e, alpha });
        const up = sameTie(e, asked) || sameTie(e, pointed);
        ctx.beginPath(); ctx.roundRect(box.x1, box.y1, w * 2, 19, 9.5);
        ctx.globalAlpha = alpha * .95; ctx.fillStyle = up ? '#23423a' : '#121d1a'; ctx.fill();
        ctx.globalAlpha = alpha * (up ? 1 : .6); ctx.strokeStyle = up ? '#fff' : e.b.color; ctx.lineWidth = 1; ctx.stroke();
        ctx.globalAlpha = alpha; ctx.fillStyle = '#e6efec'; ctx.font = font; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(text, (box.x1 + box.x2) / 2, (box.y1 + box.y2) / 2 + .5);
    }

    function paint() {
        if (!W || !nodes.length) return;
        const ratio = view.width / W, e = glide(), back = move ? move.back + ((focus ? .13 : 1) - move.back) * e : focus ? .13 : 1;
        for (const n of nodes) place(n, e, back);
        boxes = []; phrases = [];
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, view.width, view.height);

        // The lines stay with the places of the overview; while nodes find those places, the lines fade in.
        const calm = (1 - .78 * dim * !focus) * back ** 2 * (move?.fresh ? e ** 3 : 1), thin = clamp(4.6 / Math.sqrt(edges.length || 1), .1, .42);
        ctx.setTransform(ratio * cam.k, 0, 0, ratio * cam.k, ratio * cam.x, ratio * cam.y);
        ctx.lineWidth = 1 / cam.k;
        for (const { color, shared, path } of paths) {
            ctx.strokeStyle = color; ctx.globalAlpha = clamp(thin * Math.sqrt(far()), 0, .42) * calm * (shared ? .75 : 1); ctx.stroke(path);
        }
        if (spine.length) {
            ctx.strokeStyle = '#8ac1b3'; ctx.globalAlpha = .3 * calm; ctx.setLineDash([5 / cam.k, 7 / cam.k]);
            for (const path of spine) ctx.stroke(path);
            ctx.setLineDash([]);
        }
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

        const near = lit?.near, isLit = n => n === lit?.node || near?.has(n);
        const quiet = 1 - .8 * dim, bright = edges.filter(e => e.strong);
        for (const edge of bright) if (!focus || move) drawEdge(edge, .78 * calm * (lit && !focus ? 1 - .85 * dim : 1), 1.5);
        if (lit && !focus) for (const { edge } of lit.ties) drawEdge(edge, .85 * dim, 1.7);
        for (const m of members) if (m.tie) drawEdge(m.tie, .8 * m.alpha * (lit && lit.node !== focus && lit.node !== m ? 1 - .6 * dim : 1), lit?.node === m ? 2.2 : 1.5);

        const order = n => n === focus || n === lit?.node ? 3 : n.member || isLit(n) ? 2 : n.kind === 'book' || n.kind === 'theme' ? 1 : 0;
        const rank = nodes.map(n => [order(n), n]).sort((a, b) => a[0] - b[0]);
        for (const [, n] of rank) {
            const shown = !lit || isLit(n) || n === focus ? 1 : focus ? (n.member ? 1 - .45 * dim : 1) : quiet;
            drawNode(n, n.alpha * shown * (n.aside ? .5 : 1) * (focus && !n.member && order(n) ? .55 : 1), n === lit?.node && dim > .3);
        }

        // Names and phrases, the most wanted first; the rest waits until there is room.
        const seen = n => n.x > -20 && n.y > -20 && n.x < W + 20 && n.y < H + 20;
        const taken = [{ x1: W - 270, x2: W, y1: H - 50, y2: H }, { x1: 0, x2: Math.min(300, W * .4), y1: H - 50, y2: H }, { x1: 0, x2: 200, y1: 0, y2: 52 }];
        const dots = nodes.filter(n => n.alpha > .5 && seen(n) && (n.member || n.kind === 'book' || n.kind === 'theme'));
        for (const n of dots) taken.push({ x1: n.x - n.r - 1, x2: n.x + n.r + 1, y1: n.y - n.r - 1, y2: n.y + n.r + 1 });
        if (focus) {
            const late = clamp((e - .35) / .65, 0, 1);
            const name = n => {
                const own = n === lit?.node;
                drawName(n, taken, { strong: own || n === focus, must: true, full: n === focus || own, alpha: n.alpha * (!lit || own || n === focus || lit.node === focus ? 1 : 1 - .45 * dim) * late });
            };
            const phrase = m => drawPhrase(m.tie, taken, late * (lit && lit.node !== focus && lit.node !== m ? 1 - .7 * dim : 1), lit?.node === m);
            // A name can stand on any side of its node, a phrase only on its line: the books' phrases choose first.
            const own = members.filter(m => m === lit?.node), books = members.filter(m => m.kind === 'book' && m !== lit?.node), rest = members.filter(m => m.kind !== 'book' && m !== lit?.node);
            [focus, ...own, ...books].forEach(name); [...own, ...books].forEach(phrase);
            rest.forEach(name); rest.forEach(phrase);
            return;
        }
        const calmNames = (move?.fresh ? e ** 3 : 1) * back;
        if (lit) {
            drawName(lit.node, taken, { strong: true, must: true, full: true, alpha: Math.max(dim, .01) });
            const close = [...near].filter(seen).sort(byWeight);
            for (const n of close.slice(0, 40)) drawName(n, taken, { alpha: dim });
            for (const { edge } of lit.ties.slice(0, 40)) drawPhrase(edge, taken, dim);
        }
        if (dim < 1) {
            const rest = lit ? 1 - dim : 1, inView = nodes.filter(n => seen(n) && (n.kind === 'book' || n.kind === 'theme' || n === closest));
            if (closest) drawName(closest, taken, { strong: true, must: true, full: true, alpha: rest * calmNames });
            for (const n of inView.filter(n => n.kind === 'book')) if (n !== closest) drawName(n, taken, { alpha: rest * calmNames });
            for (const edge of bright) drawPhrase(edge, taken, rest * calmNames);
            for (const n of inView.filter(n => n.kind === 'theme')) if (n !== closest) drawName(n, taken, { alpha: .85 * rest * calmNames });
            const small = nodes.filter(n => n.kind !== 'book' && n.kind !== 'theme' && n !== closest && seen(n));
            // A small map has room for the phrases of all its ties.
            if (edges.length <= 40) for (const edge of edges) if (!edge.strong) drawPhrase(edge, taken, .9 * rest * calmNames);
            if (small.length <= 170) for (const n of small.sort(byWeight)) drawName(n, taken, { alpha: (n.aside ? .5 : .82) * rest * calmNames });
        }
    }
    const byWeight = (a, b) => (b.kind === 'book') - (a.kind === 'book') || (b.kind === 'theme') - (a.kind === 'theme') || a.aside - b.aside || b.degree - a.degree || a.id - b.id;

    // ---- Camera ----
    const told = () => on.zoom(Math.round(far() * 100), far() <= 1.01 && !focus, far() >= 9.9);
    const whole = () => {
        const top = 44;
        const k = Math.min((W - 60) / Math.max(1, bounds.x2 - bounds.x1), (H - HUD - 60 - top) / Math.max(1, bounds.y2 - bounds.y1), 1.4);
        return { k, x: W / 2 - (bounds.x1 + bounds.x2) / 2 * k, y: (H - HUD + 8 + top) / 2 - (bounds.y1 + bounds.y2) / 2 * k };
    };
    function hold(c) {
        const x1 = bounds.x1 * c.k, x2 = bounds.x2 * c.k, y1 = bounds.y1 * c.k, y2 = bounds.y2 * c.k;
        c.x = clamp(c.x, Math.min(W * .5 - x2, W * .5 - x1), Math.max(W * .5 - x2, W * .5 - x1));
        c.y = clamp(c.y, Math.min(H * .45 - y2, H * .45 - y1), Math.max(H * .45 - y2, H * .45 - y1));
        return c;
    }

    /** Spreads the map over the shape of the stage, so that a wide window is not left empty at its sides. */
    function spread() {
        const xs = nodes.map(n => n.rawX), ys = nodes.map(n => n.rawY);
        const x1 = Math.min(...xs), x2 = Math.max(...xs), y1 = Math.min(...ys), y2 = Math.max(...ys);
        const want = (W - 60) / Math.max(120, H - HUD - 60), have = Math.max(80, x2 - x1) / Math.max(80, y2 - y1);
        const sx = clamp(Math.sqrt(want / have) ** 1.6, .7, 1.5), sy = clamp(1 / Math.sqrt(want / have) ** .4, .8, 1.4);
        scale = { sx, sy };
        for (const n of nodes) { n.hx = n.rawX * sx; n.hy = n.rawY * sy; }
        bounds = { x1: x1 * sx - 30, x2: x2 * sx + 30, y1: y1 * sy - 22, y2: y2 * sy + 40 };
        buildPaths();
    }

    function resize() {
        const w = host.clientWidth, h = host.clientHeight;
        if (!w || !h || (w === W && h === H)) return false;
        const ratio = Math.min(2, devicePixelRatio || 1);
        W = w; H = h; view.width = Math.round(w * ratio); view.height = Math.round(h * ratio);
        if (!nodes.length) return false; // nothing stands here yet: the map still has to be drawn
        spread(); cam = whole(); fitK = cam.k; camBefore = null; camMove = null;
        if (focus) gather(false);
        told(); last = performance.now(); paint();
        return true;
    }

    // ---- Glides ----
    const now = n => ({ x: n.x, y: n.y, r: n.r, alpha: n.alpha });
    const start = (time, back, fresh = false) => { last = performance.now(); move = { start: last, time: still ? 1 : time, back, fresh }; wake(); };
    const backNow = () => { const e = glide(); return move ? move.back + ((focus ? .13 : 1) - move.back) * e : focus ? .13 : 1; };

    /** Lays what the node is tied to around it. */
    function gather(moving = true) {
        const { center, slots } = ringSlots(W, H, members.length), from = home(focus);
        const angles = members.map(n => (n.extra ? null : Math.atan2((n.hy - focus.hy) / H, (n.hx - focus.hx) / W)));
        const places = assignSlots(angles, slots);
        focus.glide = { from: moving ? now(focus) : { ...center, r: sizeOf(focus), alpha: 1 }, to: center };
        members.forEach((n, i) => { const to = places[i] || center; n.glide = { from: moving ? now(n) : { ...to, r: sizeOf(n), alpha: 1 }, to }; });
        return from;
    }

    function setHover(n) {
        if (n === hover) return;
        hover = n;
        if (n) {
            const ties = edges.filter(e => e.a === n || e.b === n).map(edge => ({ edge, other: edge.a === n ? edge.b : edge.a })).sort((a, b) => byWeight(a.other, b.other));
            lit = { node: n, near: new Set(ties.map(t => t.other)), ties };
        }
        view.style.cursor = n ? 'pointer' : '';
        on.hover(n?.item || null);
        last = performance.now();
        wake();
    }

    function nodeAt(x, y, reach = 0) {
        const pool = focus ? [focus, ...members] : nodes;
        let best = null, least = Infinity;
        for (const n of pool) {
            const d = Math.hypot(n.x - x, n.y - y), big = n.kind === 'book' || n.kind === 'theme';
            const room = n.r + (focus || big ? 9 : 5) + reach;
            if (d <= room && d - n.r * (big ? 1.5 : 1) < least) { best = n; least = d - n.r * (big ? 1.5 : 1); }
        }
        return best || boxes.find(b => x > b.x1 && x < b.x2 && y > b.y1 && y < b.y2 && b.n.alpha > .5)?.n || null;
    }

    /** The tie whose phrase stands here. A phrase lies above the dots, so it is asked before them. */
    const tieAt = (x, y, reach = 0) => phrases.find(b => b.alpha > .4 && x > b.x1 - reach && x < b.x2 + reach && y > b.y1 - reach && y < b.y2 + reach)?.e || null;

    function setPointed(tie) {
        if (tie === pointed) return;
        pointed = tie;
        view.style.cursor = tie || hover ? 'pointer' : '';
        wake();
    }

    /** The text of a tie stands beside its phrase; when the map moves away under it, it closes. */
    const dropTie = () => { if (asked) { asked = null; on.tie(null); } };

    /** Zooming comes closer and opens nothing on the way, however full the map is. Only who is as close as it goes and then
     *  zooms in on a node once more asks about it, and the map turns to it. Zooming out leads back. */
    function zoomBy(factor, x, y, reach = 0) {
        const time = performance.now(), amount = Math.log(factor);
        // One long movement that ends at the limit asks nothing: the next one does.
        if (time - motion.at > 450) motion.asks = far() >= MOST_ZOOM * .99;
        motion.at = time;
        if (time < quietUntil || !nodes.length) return;
        dropTie();
        const n = nodeAt(x, y, reach);
        if (n !== push.node || time - push.at > 700 || Math.sign(amount) !== Math.sign(push.sum || amount)) push = { node: n, sum: 0 };
        push.at = time; push.sum += amount;
        if (focus) {
            if (push.sum < -LEAVE_ZOOM) { quietUntil = time + 420; on.focus(null); }
            else if (n && n !== focus && push.sum > FOCUS_ZOOM) { quietUntil = time + 420; on.focus(n.item); }
            return;
        }
        if (n && motion.asks && push.sum > FOCUS_ZOOM) { quietUntil = time + 420; camBefore = { ...cam }; on.focus(n.item); return; }
        camMove = null;
        const k = clamp(cam.k * factor, fitK, fitK * MOST_ZOOM), ratio = k / cam.k;
        cam = k <= fitK * 1.001 ? whole() : hold({ k, x: x - (x - cam.x) * ratio, y: y - (y - cam.y) * ratio });
        told(); wake();
    }

    // ---- Hands and keys ----
    const fingers = new Map();
    let grip = null, pinch = null, lastClick = null;
    const spot = event => { const r = view.getBoundingClientRect(); return { x: event.clientX - r.left, y: event.clientY - r.top }; };
    view.onpointerdown = event => {
        if (event.button) return;
        const p = spot(event);
        fingers.set(event.pointerId, p);
        view.setPointerCapture(event.pointerId);
        if (fingers.size === 2) { const [a, b] = fingers.values(); pinch = Math.hypot(a.x - b.x, a.y - b.y); grip = null; return; }
        // A finger that is nearer to a dot than to a phrase means the dot.
        const touch = event.pointerType === 'touch', tie = tieAt(p.x, p.y) || (touch && !nodeAt(p.x, p.y, 9) && tieAt(p.x, p.y, 8)) || null;
        const n = tie ? null : nodeAt(p.x, p.y, touch ? 9 : 0);
        grip = { p, n, tie, cam: { ...cam }, hx: n?.hx, hy: n?.hy, moved: false };
    };
    view.onpointermove = event => {
        const p = spot(event);
        if (fingers.has(event.pointerId)) fingers.set(event.pointerId, p);
        if (fingers.size === 2) {
            const [a, b] = fingers.values(), d = Math.hypot(a.x - b.x, a.y - b.y);
            if (pinch && Math.abs(d - pinch) > 2) { zoomBy(d / pinch, (a.x + b.x) / 2, (a.y + b.y) / 2, 14); pinch = d; }
            return;
        }
        if (!grip) { if (event.pointerType !== 'touch') { const tie = tieAt(p.x, p.y); setHover(tie ? null : nodeAt(p.x, p.y)); setPointed(tie); } return; }
        const dx = p.x - grip.p.x, dy = p.y - grip.p.y;
        if (!grip.moved && Math.hypot(dx, dy) < 6) return;
        grip.moved = true;
        if (focus) return;
        dropTie();
        if (grip.n) {
            grip.n.hx = grip.hx + dx / cam.k; grip.n.hy = grip.hy + dy / cam.k;
            buildPaths();
        } else {
            camMove = null; view.style.cursor = 'grabbing';
            cam = hold({ k: cam.k, x: grip.cam.x + dx, y: grip.cam.y + dy });
        }
        wake();
    };
    const release = event => {
        fingers.delete(event.pointerId);
        if (fingers.size) { grip = null; return; }
        const g = grip;
        grip = null; pinch = null; view.style.cursor = hover || pointed ? 'pointer' : '';
        if (!g || g.moved || event.type === 'pointercancel') return;
        const time = performance.now();
        // The second click of a double one belongs to the node of the first, which may have glided away.
        if (lastClick && time - lastClick.time < 380) { const { item } = lastClick; lastClick = null; on.open(item); return; }
        lastClick = g.n ? { item: g.n.item, time } : null;
        if (g.tie) { asked = g.tie; on.tie(g.tie.a.item, g.tie.b.item, phrases.find(b => sameTie(b.e, asked)) || { x1: g.p.x, x2: g.p.x, y1: g.p.y, y2: g.p.y }); wake(); return; }
        if (g.n) { camBefore ??= { ...cam }; on.click(g.n.item); } else if (focus) on.focus(null);
    };
    view.onpointerup = view.onpointercancel = release;
    view.onpointerleave = () => { if (!grip) { setHover(null); setPointed(null); } };
    const wheel = event => {
        event.preventDefault();
        const p = spot(event), delta = event.deltaY * (event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 400 : 1);
        zoomBy(Math.exp(clamp(-delta, -120, 120) * (event.ctrlKey ? .008 : .0014)), p.x, p.y);
    };
    view.addEventListener('wheel', wheel, { passive: false });
    view.onkeydown = event => {
        const way = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[event.key];
        if (way) {
            event.preventDefault();
            const from = hover || focus || { x: W / 2, y: H / 2 }, pool = (focus ? [focus, ...members] : nodes).filter(n => n !== hover && n.x > 0 && n.x < W && n.y > 0 && n.y < H);
            const cost = n => { const dx = n.x - from.x, dy = n.y - from.y, on = dx * way[0] + dy * way[1]; return on <= 1 ? Infinity : on + 2.2 * Math.abs(dx * way[1] + dy * way[0]); };
            const next = pool.reduce((a, n) => (cost(n) < (a ? cost(a) : Infinity) ? n : a), null);
            if (next) setHover(next);
        } else if ((event.key === 'Enter' || event.key === ' ') && (hover || focus)) {
            event.preventDefault();
            if (hover && hover !== focus) { camBefore ??= { ...cam }; on.click(hover.item); } else on.open(focus.item);
        }
    };
    view.onfocus = wake;
    view.onblur = () => setHover(null);

    // Where the nodes stand, for tests and measurements: a canvas holds no elements to ask.
    view.standing = () => ({ focus: focus?.id ?? null, far: far(), gliding: !!move, nodes: nodes.map(({ id, title, kind, x, y, r, alpha, member }) => ({ id, title, kind, x, y, r, alpha, member: !!member })), names: boxes.map(({ n, x1, y1, x2, y2 }) => ({ id: n.id, x1, y1, x2, y2 })),
        phrases: phrases.map(({ e, alpha, x1, y1, x2, y2 }) => ({ from: e.a.id, to: e.b.id, relation: e.relation, alpha, x1, y1, x2, y2 })) });

    return {
        view,
        resize,
        /** Shows a map: `list` = [{ item, x, y, color, name, order, aside }], `ties` = [{ from, to, relation, strong, shared }]. */
        show(list, ties, { spineRows = [], first = null } = {}) {
            view.hidden = false;
            const key = list.map(n => n.item.id).join(), same = key === setKey, old = byId;
            const had = nodes.length > 0;
            if (!same) {
                hover = lit = null; dim = 0; focus = null; members = []; camBefore = null; move = null; camMove = null;
                setKey = key;
                nodes = list.map(({ item, x, y, color, name, order }) => ({
                    item, id: item.id, kind: item.kind || 'note', title: item.title, name: name || item.title, degree: item.links.size,
                    color, order, rawX: x, rawY: y, hx: x, hy: y, x: 0, y: 0, r: 0, alpha: 0, aside: false
                }));
                byId = new Map(nodes.map(n => [n.id, n]));
                crowded = nodes.length > 220;
            }
            list.forEach(({ item, aside }) => { byId.get(item.id).aside = !!aside; });
            closest = first ? byId.get(first.id) : null;
            edges = ties.map(({ from, to, relation, strong, shared }) => ({
                a: byId.get(from), b: byId.get(to), relation, strong, shared, sign: (from + to) % 2 ? -1 : 1
            }));
            if (!W) resize();
            if (!same) {
                spread(); cam = whole(); fitK = cam.k;
                if (had) for (const n of nodes) {
                    const was = old.get(n.id);
                    n.glide = { from: was ? now(was) : { ...home(n), r: 0, alpha: 0 }, to: null };
                }
                spine = [];
                const { sx, sy } = scale;
                for (const row of spineRows) if (row.length > 1) {
                    const path = new Path2D();
                    row.forEach((p, i) => (i ? path.lineTo(p.x * sx, p.y * sy) : path.moveTo(p.x * sx, p.y * sy)));
                    spine.push(path);
                }
                start(had ? 520 : 1, 1, had);
            } else buildPaths();
            told(); wake();
        },
        /** Turns to a node: `around` = [{ item, relation, color, name, order }], strongest first. Returns how many of them fit. */
        focus(item, around = []) {
            if (!item) {
                if (!focus) return 0;
                const back = backNow();
                for (const n of [focus, ...members]) { n.glide = { from: now(n), to: null }; n.member = false; n.tie = null; }
                focus = null; members = []; hover = null;
                if (camBefore) camMove = { from: { ...cam }, to: camBefore, start: performance.now(), time: still ? 1 : 480 };
                camBefore = null;
                start(480, back); on.hover(null); told();
                return 0;
            }
            resize();
            const back = backNow(), leaving = new Set(focus ? [focus, ...members] : []);
            const node = ({ item: own, color, name, order }) => {
                if (byId.has(own.id)) return byId.get(own.id);
                const at = focusNode ? { hx: focusNode.hx, hy: focusNode.hy } : { hx: (bounds.x1 + bounds.x2) / 2, hy: (bounds.y1 + bounds.y2) / 2 };
                Object.assign(at, { rawX: at.hx / scale.sx, rawY: at.hy / scale.sy });
                const made = { item: own, id: own.id, kind: own.kind || 'note', title: own.title, name: name || own.title, degree: own.links.size, color, order,
                    ...at, extra: true, aside: false, r: 2, alpha: 0 };
                Object.assign(made, focusNode ? { x: focusNode.x, y: focusNode.y } : home(made));
                nodes.push(made); byId.set(own.id, made);
                return made;
            };
            let focusNode = null;
            focusNode = node(item.item ? item : { item });
            const fit = ringSlots(W, H, around.length).slots.length;
            focus = focusNode; focus.member = true; focus.tie = null; leaving.delete(focus);
            members = around.slice(0, fit).map(entry => {
                const n = node(entry);
                n.member = true; n.side = 0; n.tie = { a: focus, b: n, relation: entry.relation, sign: n.id % 2 ? 1 : -1 };
                leaving.delete(n);
                return n;
            });
            focus.side = 0;
            for (const n of leaving) { n.member = false; n.tie = null; n.glide = { from: now(n), to: null }; }
            hover = lit = null; dim = 0;
            gather(); start(520, back); told();
            return fit;
        },
        /** The text of a tie was closed. */
        letGo() { asked = null; wake(); },
        zoom(factor) { zoomBy(factor, W / 2, (H - HUD) / 2); },
        fit() {
            if (focus) { camBefore = null; on.focus(null); }
            if (!nodes.length) return;
            camMove = { from: { ...cam }, to: whole(), start: performance.now(), time: still ? 1 : 380 };
            wake();
        },
        hide() { view.hidden = true; setKey = ''; nodes = []; byId = new Map(); edges = []; focus = null; members = []; hover = lit = asked = pointed = null; phrases = []; },
        dispose() { cancelAnimationFrame(raf); view.removeEventListener('wheel', wheel); view.remove(); }
    };
}
