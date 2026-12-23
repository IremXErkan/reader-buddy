// The reader says what is missing or wrong in the wiki on the screen: the form for it, how the correction goes and what has
// come of it. Which sessions have read the place is found on the server.

import { onLocaleChange, t } from '../frontend/src/i18n/index.js';
import { node } from './wiki-page.js';

const el = name => document.getElementById('wiki-remark' + (name ? '-' + name : ''));
/** Written only when it says something new, for a screen reader reads it out each time. */
const say = (element, text) => { if (element.textContent !== text) element.textContent = text; };

/** `target()` is the wiki on the screen as { bookId, versionId, title, ready, provider, model, modelName }, or null when no
 *  sessions stand behind it. `holds(bookId)` tells whether the entries of a book are in it, `shows(entry)` whether a changed
 *  one lies within the reader's limit, and `link(title)` leads to it. */
export function createWikiRemark({ work, target, holds, shows, link, connect }) {
    const panel = el(), open = el('open'), form = el('form'), words = el('text'), hint = el('hint'), send = el('send');
    const state = el('state'), said = el('said'), note = el('note'), asked = el('asked'), changed = el('changed');
    const watch = el('watch'), again = el('again'), end = el('end');
    // Whether the form is open, a request of ours is on its way, and why the last one failed.
    let writing = false, sending = false, problem = '';
    const drawn = new Map(), rowOf = listing => listing.closest('dl > div');

    /** Fills an element anew only when its content would differ: the focus may be on a link in it. */
    function fill(element, from, content) {
        const key = JSON.stringify(from);
        if (drawn.get(element) === key) return;
        drawn.set(element, key);
        element.replaceChildren(...content());
    }

    function drawForm({ provider, modelName }) {
        say(hint, problem || t(provider ? 'wiki.remarkHint' : 'wiki.remarkNoAccount', { model: modelName }));
        hint.classList.toggle('is-failed', !!problem);
        say(send, t(provider ? 'wiki.remarkSend' : 'wiki.connectAccount'));
    }

    function drawState({ running, text, asked: sessions, changed: entries, answer, error }) {
        say(said, text);
        say(note, error || (!running ? answer || t('wiki.remarkDone')
            : t(!sessions.length ? 'wiki.remarkLooking' : sessions.some(session => session.running) ? 'wiki.remarkFixing' : 'wiki.remarkClosing')));
        note.classList.toggle('is-failed', !!error);

        rowOf(asked).hidden = !sessions.length;
        fill(asked, sessions, () => sessions.map(({ volume, part, parts, call }) => {
            const item = node('li');
            const name = node(call ? 'a' : 'span', [volume && t('wiki.remarkVolume', { volume }), t('server.callReading', { part, parts })].filter(Boolean).join(' · '));
            if (call) name.href = '/calls?id=' + encodeURIComponent(call);
            item.append(name);
            return item;
        }));

        const standing = entries.filter(({ gone }) => !gone), near = standing.filter(shows);
        const further = [['wiki.remarkHidden', standing.length - near.length], ['wiki.remarkGone', entries.length - standing.length]];
        rowOf(changed).hidden = !entries.length && (running || !!error);
        fill(changed, [near, further], () => [
            ...near.map(({ title, volume, isNew }) => {
                const item = node('li'), about = [volume && t('wiki.remarkVolume', { volume }), isNew && t('wiki.remarkNew')].filter(Boolean).join(', ');
                item.append(link(title), about && ` (${about})`);
                return item;
            }),
            ...further.filter(([, count]) => count).map(([key, count]) => node('li', t(key, { count }))),
            ...(entries.length ? [] : [node('li', t('wiki.remarkNone'))])
        ]);

        watch.hidden = !running;
        again.hidden = running;
        say(again, t(error ? 'wiki.remarkRetry' : 'wiki.remarkAgain'));
        say(end, t(running ? 'wiki.stop' : 'common.close'));
    }

    function draw() {
        const at = target(), remark = at && work.remark(), stands = !!remark && holds(remark.bookId) && (remark.running || !writing);
        const focused = document.activeElement, inside = panel.contains(focused);
        if (!at) {
            writing = false;
            words.value = problem = '';
        }
        panel.hidden = !stands && !writing;
        form.hidden = stands;
        state.hidden = !stands;
        open.hidden = !at?.ready || stands;
        open.setAttribute('aria-expanded', String(!panel.hidden));
        if (stands) drawState(remark);
        else if (writing) drawForm(at);
        // What had the focus may be gone now.
        if (inside && (!focused.isConnected || focused.closest('[hidden]'))) (open.hidden ? state : open).focus();
    }

    function write(on) {
        writing = on;
        problem = '';
        draw();
        if (on) words.focus();
    }
    /** Asks the server for one thing at a time; false when that failed or something is on its way. */
    async function request(call, failed) {
        if (sending) return false;
        sending = true;
        try {
            await call();
            return true;
        } catch (error) {
            failed(error.message);
            return false;
        } finally { sending = false; }
    }

    open.onclick = () => write(!writing);
    el('cancel').onclick = () => write(false);
    again.onclick = () => {
        const { error, text } = work.remark();
        if (error) words.value = text;
        write(true);
    };
    end.onclick = async () => {
        const { running, text } = work.remark();
        // Whoever stops it may want to put it in other words.
        if (await request(work.dropRemark, message => { say(note, message); note.classList.add('is-failed'); }) && running) words.value ||= text;
    };
    form.addEventListener('keydown', event => {
        if (event.key === 'Escape') return write(false);
        if (event.target !== words || event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        form.requestSubmit();
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        const { bookId, versionId, title, provider, model } = target(), text = words.value.trim();
        if (!provider) return connect();
        if (!text) return words.focus();
        problem = '';
        if (await request(() => work.amend(bookId, { versionId, text, provider, model, ...(title ? { title } : {}) }), message => { problem = message; })) {
            writing = false;
            words.value = '';
        }
        draw();
    });
    onLocaleChange(() => {
        drawn.clear();
        draw();
    });

    return { draw };
}
