'use strict';
// Turns a model's layered SVG portrait into the player's three still frames.
// The drawing is rebuilt from an allowlist, so nothing that runs or loads can reach the page.

const { httpError } = require('../../../utils/http-error');
const { t } = require('../../../utils/locale');

const FRAME_SIZE = 448;
const MAX_SVG_CHARS = 160_000;
const MAX_NODES = 4000;
const LAYERS = ['mouth-closed', 'mouth-open', 'eyes-open', 'eyes-closed'];
const HIDDEN = {
    idle: ['mouth-open', 'eyes-closed'],
    talk: ['mouth-closed', 'eyes-closed'],
    blink: ['mouth-open', 'eyes-open']
};
const SHAPES = new Set(['path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon', 'use']);
const ELEMENTS = new Set([...SHAPES, 'svg', 'g', 'defs', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask']);
const PAINT = new Set(['fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap',
    'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset', 'opacity', 'stop-color', 'stop-opacity',
    'clip-path', 'clip-rule', 'mask']);
const ATTRIBUTES = new Set([...PAINT, 'id', 'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'fx', 'fy',
    'width', 'height', 'points', 'transform', 'viewBox', 'offset', 'gradientUnits', 'gradientTransform', 'spreadMethod',
    'clipPathUnits', 'maskUnits', 'maskContentUnits', 'href']);

const invalid = () => Object.assign(httpError(502, t('server.badDrawing')), { reason: 'invalid_svg' });
const safeValue = (name, value) => {
    if (name === 'href') return /^#[\w:.-]+$/.test(value);
    if (/url\(/i.test(value) && !/^\s*url\(\s*['"]?#[\w:.-]+['"]?\s*\)\s*$/i.test(value)) return false;
    return !/[<>&\\]|javascript:|expression\(/i.test(value);
};

function readAttributes(source) {
    const attributes = {};
    const put = (name, value) => {
        const key = name === 'xlink:href' ? 'href' : name;
        const text = value.trim();
        if (ATTRIBUTES.has(key) && safeValue(key, text)) attributes[key] = text;
    };
    for (const [, name, double, single] of source.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const value = double ?? single ?? '';
        if (name !== 'style') { put(name, value); continue; }
        for (const rule of value.split(';')) {
            const at = rule.indexOf(':');
            const property = rule.slice(0, at).trim();
            if (at > 0 && PAINT.has(property)) put(property, rule.slice(at + 1));
        }
    }
    return attributes;
}

/** The drawing as a tree of allowed elements; a disallowed element goes with everything inside it. */
function parseSvg(source) {
    const root = { name: '', children: [] };
    const stack = [root];
    let skipped = 0, nodes = 0;
    const tag = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[?!][^>]*>|<(\/?)([\w:-]+)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
    for (const match of source.matchAll(tag)) {
        const [, closing, name, rest, selfClosing] = match;
        if (!name) continue;
        if (closing) {
            if (skipped) { skipped--; continue; }
            if (stack.length < 2 || stack.at(-1).name !== name) throw invalid();
            stack.pop();
            continue;
        }
        if (skipped || !ELEMENTS.has(name)) {
            if (!selfClosing) skipped++;
            continue;
        }
        if (++nodes > MAX_NODES) throw invalid();
        const node = { name, attributes: readAttributes(rest), children: [] };
        stack.at(-1).children.push(node);
        if (!selfClosing) stack.push(node);
    }
    if (stack.length !== 1 || root.children.length !== 1 || root.children[0].name !== 'svg') throw invalid();
    return root.children[0];
}

function write(node, hidden) {
    if (hidden.includes(node.attributes.id)) return '';
    const attributes = Object.entries(node.attributes).map(([name, value]) => ` ${name}="${value.replace(/"/g, '&quot;')}"`).join('');
    const inside = node.children.map(child => write(child, hidden)).join('');
    return inside ? `<${node.name}${attributes}>${inside}</${node.name}>` : `<${node.name}${attributes}/>`;
}

const hasShape = node => SHAPES.has(node.name) || node.children.some(hasShape);

/** { frames: { idle, talk, blink }, gender } from a model's answer that holds one layered <svg>. */
function buildSvgFrames(raw) {
    const text = String(raw || '');
    const from = text.indexOf('<svg'), to = text.lastIndexOf('</svg>');
    if (from < 0 || to < from || to - from > MAX_SVG_CHARS) throw invalid();
    const source = text.slice(from, to + 6);
    const gender = source.slice(0, source.indexOf('>')).match(/data-voice\s*=\s*["'](female|male)["']/i)?.[1]?.toLowerCase() || null;
    const svg = parseSvg(source);
    if (!/^\s*-?[\d.]+([\s,]+-?[\d.]+){3}\s*$/.test(svg.attributes.viewBox || '')) throw invalid();
    const layers = new Map();
    (function visit(node) {
        if (LAYERS.includes(node.attributes.id)) layers.set(node.attributes.id, node);
        node.children.forEach(visit);
    })(svg);
    if (LAYERS.some(id => !layers.has(id) || !hasShape(layers.get(id)))) throw invalid();
    // Models hide the spare layers themselves; which one shows is the frame's decision.
    for (const layer of layers.values()) delete layer.attributes.opacity;
    svg.attributes = { viewBox: svg.attributes.viewBox };
    const inside = hidden => svg.children.map(child => write(child, hidden)).join('');
    const frame = hidden => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${svg.attributes.viewBox}" width="${FRAME_SIZE}" height="${FRAME_SIZE}">${inside(hidden)}</svg>`;
    return { frames: Object.fromEntries(Object.entries(HIDDEN).map(([name, hidden]) => [name, frame(hidden)])), gender };
}

module.exports = { buildSvgFrames, FRAME_SIZE, LAYERS };
