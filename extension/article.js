// The main article of a web page, as the extension reads it (player.js): its headline and the text blocks of its body,
// without menus, ads, comments, sharing bars or lists of other stories. The body is the element whose paragraphs say
// the most (Mozilla Readability's scoring: text, commas, links). Nothing in the page is changed.
import { screenReaderOnly } from './core/reader-tts.js';

const BLOCKS = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,figcaption,dd,dt,td,th';
const BLOCK_LEVEL = 'address,article,aside,blockquote,details,dialog,dd,div,dl,dt,fieldset,figcaption,figure,footer,form,' +
    'h1,h2,h3,h4,h5,h6,header,hgroup,hr,li,main,nav,ol,p,pre,section,table,ul';
// Page furniture by its tag or role, never read as the article.
const FURNITURE = 'nav,aside,footer,form,dialog,menu,button,select,textarea,script,style,noscript,template,iframe,svg,' +
    '[hidden],[aria-hidden="true"],[role="navigation"],[role="complementary"],[role="contentinfo"],[role="search"],' +
    '[role="menu"],[role="menubar"],[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
// Boxes named like ads, comments, sharing, photo credits or other stories (Readability's list, with Turkish names), unless the name
// also says they hold the article ("article-body comments-on").
const UNLIKELY = /-ad-|(^|[\s_-])(ads?|advert\w*|adslot|banner|breadcrumbs?|combx|comments?|community|cookies?|consent|copyright|credits?|disqus|gdpr|footer|menu|newsletter|outbrain|taboola|paywall|popup|promo|related|recommend\w*|remark|replies|share|sharing|shoutbox|sidebar|skyscraper|social|sponsor\w*|subscribe|supplemental|tags?|yorum\w*|reklam\w*|ilgili|paylas\w*|etiket\w*|sosyal)([\s_-]|$)/iu;
const LIKELY = /article|body|content|main|story/iu;
const POSITIVE = /article|body|content|entry|main|page|post|text|blog|story|haber|icerik/iu;
const NEGATIVE = /hidden|banner|comment|footer|masthead|media|meta|outbrain|promo|related|scroll|share|sidebar|sponsor|shopping|tags|widget/iu;

const words = text => text.replace(/\s+/gu, ' ').trim();
const plain = text => text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const nameOf = element => `${typeof element.className === 'string' ? element.className : ''} ${element.id}`;

function linkDensity(element, text = words(element.textContent)) {
    let links = 0;
    for (const link of element.querySelectorAll('a')) links += words(link.textContent).length;
    return text.length ? links / text.length : 0;
}

// A div is read as one block when it says something itself or holds only inline content.
function isBlock(element) {
    if (element.matches(BLOCKS)) return true;
    if (element.tagName !== 'DIV') return false;
    if ([...element.childNodes].some(node => node.nodeType === 3 && node.data.trim())) return true;
    return ![...element.children].some(child => child.matches(BLOCK_LEVEL)) && /\S/u.test(element.textContent);
}

/** The page's article: { section, blocks }: its text blocks in reading order and an element holding them all. */
export function findArticle(document) {
    const left = new Map();
    // Left out with all it holds: furniture, a box named like it, one not shown (or shown to screen readers only), or
    // a label drawn over a picture (its credit, a "video" badge).
    function junk(element) {
        if (!left.has(element)) {
            const name = nameOf(element);
            const style = getComputedStyle(element);
            left.set(element, element.matches(FURNITURE) || UNLIKELY.test(name) && !LIKELY.test(name) ||
                // A display:contents box draws no box of its own, so checkVisibility says false; its children decide.
                style.display !== 'contents' && element.checkVisibility?.({ visibilityProperty: true, checkVisibilityCSS: true }) === false ||
                screenReaderOnly(element, style) || style.position === 'absolute' && !element.querySelector('h1,h2,h3') &&
                !!element.parentElement?.querySelector(':scope > img, :scope > picture, :scope > video'));
        }
        return left.get(element);
    }
    const inJunk = element => {
        for (let parent = element; parent && parent !== document.body; parent = parent.parentElement) if (junk(parent)) return true;
        return false;
    };

    // Readability's scores: a paragraph's text and commas count for its parent, half for its grandparent and less
    // further up; boxes named like an article's body count more, those named like furniture less.
    function container() {
        const scores = new Map();
        for (const element of document.body.querySelectorAll('p,pre,blockquote,div')) {
            if (element.tagName === 'DIV' && !isBlock(element) || inJunk(element)) continue;
            const text = words(element.textContent);
            if (text.length < 25) continue;
            const score = 1 + (text.match(/[,،、，]/gu) || []).length + Math.min(3, Math.floor(text.length / 100));
            let ancestor = element.parentElement;
            for (let level = 0; ancestor && ancestor !== document.documentElement && level < 5; level++, ancestor = ancestor.parentElement) {
                if (!scores.has(ancestor)) scores.set(ancestor, (POSITIVE.test(nameOf(ancestor)) ? 25 : 0) - (NEGATIVE.test(nameOf(ancestor)) ? 25 : 0));
                scores.set(ancestor, scores.get(ancestor) + score / (level === 0 ? 1 : level === 1 ? 2 : level * 3));
            }
        }
        // Links lower a score; the highest scores first, as no link raises one.
        let best = null, bestScore = 0;
        for (const [element, score] of [...scores].sort((a, b) => b[1] - a[1])) {
            if (score <= bestScore) break;
            const value = score * (1 - linkDensity(element));
            if (value > bestScore) { best = element; bestScore = value; }
        }
        // Boxes named like the body hold its other parts (each answer of a chat, each post of a thread), however
        // far apart: the body is the box holding them all (Readability's same-class siblings).
        const name = typeof best?.className === 'string' && best.className.trim();
        if (name) {
            const twins = [...document.body.getElementsByTagName(best.tagName)].filter(element => element.className === best.className &&
                !inJunk(element) && words(element.textContent).length >= 25);
            while (best.parentElement && best.parentElement !== document.documentElement && !twins.every(twin => best.contains(twin))) best = best.parentElement;
        }
        // A body cut in parts (an ad between them) is their parent, which scores about as much as one part.
        while (best?.parentElement && best.parentElement !== document.documentElement &&
            (scores.get(best.parentElement) || 0) >= 0.75 * scores.get(best)) best = best.parentElement;
        return best || document.body;
    }

    // The headline: the heading the page's title names, in the body or nearest before it; else the body's first h1,
    // else the nearest h1 before it in the same article.
    function headline(body) {
        const title = plain(document.querySelector('meta[property="og:title"]')?.content || document.title || '');
        const before = [], inside = [];
        for (const heading of document.body.querySelectorAll('h1,h2')) {
            if (inJunk(heading) || plain(heading.textContent).length < 8) continue;
            if (body.contains(heading)) inside.push(heading);
            else if (heading.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING) before.unshift(heading);
        }
        const named = heading => {
            const text = plain(heading.textContent);
            return text.length >= 15 && title && (title.includes(text) || text.includes(title));
        };
        return [...inside, ...before].find(named) || inside.find(heading => heading.tagName === 'H1') ||
            before.find(heading => heading.tagName === 'H1' && heading.closest('article,main,[role="main"]')?.contains(body)) || null;
    }

    // The outermost blocks from `from` to the end of `to` under `element`, in reading order, without furniture and
    // blocks or boxes that are mostly links (lists of other stories, tags, a "most read" box with its heading).
    function gather(element, from, to, blocks) {
        for (const child of element.children) {
            if (junk(child)) continue;
            if (child !== from && child.contains(from) || child !== to && child.contains(to)) {
                gather(child, from, to, blocks);
                continue;
            }
            const afterStart = child === from || from.compareDocumentPosition(child) & Node.DOCUMENT_POSITION_FOLLOWING;
            const beforeEnd = to.contains(child) || child.compareDocumentPosition(to) & Node.DOCUMENT_POSITION_FOLLOWING;
            if (!afterStart || !beforeEnd) continue;
            const text = words(child.textContent);
            if (child !== from && child !== to && linkDensity(child, text) > 0.5) continue;
            if (!isBlock(child)) gather(child, from, to, blocks);
            else if (/\p{L}/u.test(text)) blocks.push(child);
        }
    }

    const body = container();
    const head = headline(body);
    let section = head || body;
    while (!section.contains(body)) section = section.parentElement;
    const blocks = [];
    if (!head && isBlock(body)) blocks.push(body);
    else gather(section, head || body, body, blocks);
    return { section, blocks };
}
