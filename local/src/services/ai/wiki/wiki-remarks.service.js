'use strict';
// A reader says what is missing or wrong in a wiki. A model finds the reading sessions this concerns and has them put
// it right in their own conversations; of what they answer, only what names a passage of the book gets into the wiki.

const { clean } = require('../../../utils/text');
const { httpError } = require('../../../utils/http-error');
const { textKey, t, worded } = require('../../../utils/locale');
const { createLibraryModel } = require('../../../models/library.model');
const { createWikiPageModel, subjectKey } = require('../../../models/wiki-page.model');
const { earliestWikiPos } = require('../../../../../reader-core/wiki-filter.js');
const { buildUnifiedChunkPrompt, buildRepairPrompt, buildRemarkPrompt, buildRemarkAgentPrompt, REMARK_SYSTEM_PROMPT } = require('./prompts');
const { computeParagraphPos, tagEvidencePassages, wikiGroupsFrom, mergeModularGroups } = require('./wiki.service');
const { structured, listsIn, stretchesOf } = require('./library-agent.service');

const MAX_ASKED = 12;
const MAX_WORDS = 8;
const SHOWN_PASSAGES = 12;
const SHOWN_REFUSALS = 6;

const list = value => (Array.isArray(value) ? value : []);
const articlesOf = groups => groups.flatMap(({ articles }) => articles);
const signOf = ({ source, text }) => source + '\n' + text;
const placeOf = (source, sectionChar) => source + '@' + sectionChar;
/** For a search that minds neither the kind of an apostrophe nor the dot of an i. */
const plain = text => String(text).replace(/[\u2018\u2019\u02BC]/gu, "'").replace(/[İı]/gu, 'i');
/** A word as it begins in the text, whatever ending follows. */
const wordPattern = (word, flags) => new RegExp('(?<![\\p{L}\\p{N}])' + plain(word).replace(/[.*+?^$(){}|[\]\\]/gu, '\\$&'), flags);

/** `groups` with the entries and paragraphs in `added` and without the paragraphs in `gone`. */
function amended(groups, added, gone) {
    const kept = groups.map(group => ({
        ...group,
        articles: group.articles.flatMap(article => {
            const paragraphs = article.paragraphs.filter(paragraph => !gone.has(signOf(paragraph)));
            if (paragraphs.length === article.paragraphs.length) return [article];
            return paragraphs.length ? [{ ...article, paragraphs, firstPos: earliestWikiPos(paragraphs.map(({ pos }) => pos)) }] : [];
        })
    }));
    return mergeModularGroups(kept, added);
}

/** The entries in which two states of a wiki differ, with the number of paragraphs each has won and lost. */
function differences(before, after) {
    const [old, now] = [before, after].map(groups => new Map(articlesOf(groups).map(article => [subjectKey(article.title), article])));
    const more = (own, other) => {
        const known = new Set(other?.paragraphs.map(signOf));
        return own?.paragraphs.filter(paragraph => !known.has(signOf(paragraph))).length || 0;
    };
    return [...new Set([...old.keys(), ...now.keys()])].flatMap(key => {
        const added = more(now.get(key), old.get(key)), dropped = more(old.get(key), now.get(key));
        if (!added && !dropped) return [];
        return [{ entry: (now.get(key) || old.get(key)).title, added, dropped, ...(old.has(key) ? {} : { isNew: true }), ...(now.has(key) ? {} : { gone: true }) }];
    });
}

/** The stretch of a session as it was given to the model, with the places of its passages. */
function taggedOf(session) {
    if (!session.tagged) {
        const { evidence, index } = tagEvidencePassages(session.evidence);
        const places = new Map([...index].map(([tag, { source, start }]) => [placeOf(source.id, computeParagraphPos(source, start).sectionChar), tag]));
        session.tagged = { evidence: evidence.map(({ id, text }) => ({ id, text })), index, places };
    }
    return session.tagged;
}
/** The tag of the passage a paragraph of the wiki rests on, if this session was given it. */
function tagOf(session, { source, quote, pos }) {
    const { index, places } = taggedOf(session);
    if (pos?.pdf === false) return places.get(placeOf(source, pos.sectionChar));
    // A page of a PDF has no places within it: there the quotation tells the passage.
    const words = quote.replace(/^…|…$/gu, '');
    return [...index].find(([, passage]) => passage.source.id === source && clean(passage.text).includes(words))?.[0];
}
/** What the wiki has from a session, in the shape the session writes it. */
const writtenBy = (session, groups) => groups.flatMap(({ title, articles }) => {
    const own = articles.flatMap(article => {
        const paragraphs = article.paragraphs.flatMap(paragraph => {
            const source = tagOf(session, paragraph);
            return source ? [{ text: paragraph.text, source }] : [];
        });
        return paragraphs.length ? [{ title: article.title, ...(article.character ? { character: article.character } : {}), paragraphs }] : [];
    });
    return own.length ? [{ title, articles: own }] : [];
});
/** The paragraphs a session wants dropped with { entry, source, begins }: one, or none when that is not clear. */
function meantBy(session, groups, { entry, source, begins }) {
    const tag = String(source ?? '').match(/[^\s,;[\]()]+/gu)?.find(ref => taggedOf(session).index.has(ref));
    const resting = tag ? articlesOf(groups).flatMap(article => article.paragraphs.filter(paragraph => tagOf(session, paragraph) === tag).map(paragraph => ({ article, paragraph }))) : [];
    // The title may have changed when the entries of the stretches were joined.
    const named = resting.filter(({ article }) => subjectKey(article.title) === subjectKey(entry));
    const found = named.length ? named : resting.length === 1 ? resting : [];
    const meant = found.length > 1 ? found.filter(({ paragraph }) => begins && subjectKey(paragraph.text).startsWith(subjectKey(begins))) : found;
    return meant.map(({ paragraph }) => paragraph);
}

function createWikiRemarks({ db, books, chatBooks, library, wikiPages, libraryShell = null }) {
    const notes = createLibraryModel(db);
    const pageModel = createWikiPageModel(db);
    // uid -> the last remark: how it stands, which sessions were asked, what has changed, what was answered
    const jobs = new Map();

    /** What the library reading has left of each book, by its id. */
    const readings = uid => new Map(list(JSON.parse(notes.getMap(uid)?.graph || 'null')?.documents).map(doc => [doc.id, doc]));

    /** The sessions that have read the volumes of a wiki, each with its stretch. */
    async function sessionsOf(uid, parts, { limit, signal }) {
        const docs = readings(uid), sessions = [];
        for (const { bookId, versionId, volume } of parts) {
            const doc = docs.get(bookId);
            // Other wikis are not drawn from the reading of the library, and no session stands behind their entries.
            if (versionId !== 'unified:' + bookId || !doc?.wikiGroups?.length) continue;
            const sources = await wikiPages.sourcesOf(uid, bookId, signal), chapters = await chatBooks.chapterTitles(books.get(bookId));
            const { title, language, kind, course } = doc;
            stretchesOf(sources, doc.stretches, limit).forEach(({ key, evidence }, i, { length: of }) => {
                const own = new Set(evidence.map(({ id }) => id));
                sessions.push({
                    id: `${volume ?? 1}.${i + 1}`, bookId, versionId, volume, key, part: i + 1, parts: of, title, language, kind, course, sources, evidence,
                    chapters: chapters.filter(({ section }) => own.has('C' + (section + 1))).map(chapter => chapter.title)
                });
            });
        }
        return sessions;
    }

    /** Sees to a remark. Never rejects: how it stands and what came of it is in `status`. `converse` lets a model work with
     *  tools of ours, `run` asks a session and `keptSession` finds the one that has read a stretch. `interrupt` is waited for
     *  before the wiki changes, `finish` gets what is to be written again: the volumes whose pages were all
     *  written before, and of any other the entries whose page the remark took away. */
    async function see(uid, { text, open, bookId, versionId, parts }, { limit, converse, run, keptSession, interrupt, finish, signal }) {
        const state = { running: true, bookId, versionId, text, asked: [], changed: [], answer: '' };
        const rewrite = new Map();
        let sessions = [];
        jobs.set(uid, state);

        const sessionBy = id => {
            signal.throwIfAborted();
            const session = sessions.find(item => item.id === id);
            if (!session) throw new Error('There is no such session. Use an id from "books".');
            return session;
        };

        function find({ words, session: id }) {
            // Where else a word is printed is told of every session, for one that is asked alone may not be the only one it concerns.
            const near = id && sessionBy(id), docs = readings(uid);
            const volumes = new Map(sessions.map(session => [session.bookId, session.volume]));
            return list(words).map(clean).filter(Boolean).slice(0, MAX_WORDS).map(word => {
                const has = value => wordPattern(word, 'iu').test(plain(value));
                return {
                    word,
                    printed: Object.fromEntries(sessions.flatMap(session => {
                        session.plain ||= session.evidence.map(({ text: own }) => plain(own)).join('\n');
                        const times = session.plain.match(wordPattern(word, 'giu'))?.length;
                        return times ? [[session.id, times]] : [];
                    })),
                    entries: [...volumes].flatMap(([book, volume]) => articlesOf(docs.get(book).wikiGroups).filter(({ title }) => has(title))
                        .map(({ title }) => ({ title, ...(volume ? { volume } : {}) }))),
                    ...(near ? { passages: [...taggedOf(near).index].filter(([, passage]) => has(passage.text)).slice(0, SHOWN_PASSAGES).map(([tag, passage]) => `[${tag}] ${passage.text}`) } : {})
                };
            });
        }

        /** Gives sessions the same message, side by side. */
        async function ask({ sessions: ids, message }) {
            const wanted = [...new Set(list(ids))].map(sessionBy), left = MAX_ASKED - state.asked.length;
            if (!wanted.length || !clean(message)) throw new Error('Name the sessions and say what they have to do.');
            if (wanted.length > left) throw new Error(left ? `Only ${left} more sessions can be asked about this remark.` : 'No further session can be asked about this remark. Answer the reader.');
            const answers = await Promise.all(wanted.map(session => haveItSeen(session, clean(message)).catch(error => ({ error }))));
            signal.throwIfAborted();
            // Where not one could answer, the cause lies with none of them.
            if (answers.every(({ error }) => error)) throw answers[0].error;
            return answers.map(({ error, ...answer }, i) => ({ session: wanted[i].id, ...(error ? { error: error.message } : answer) }));
        }

        /** Has one session see to a message and takes over what it answers. */
        async function haveItSeen(session, message) {
            const { volume, part, parts: of } = session;
            const asked = { ...(volume ? { volume } : {}), part, parts: of, call: null, running: true };
            state.asked.push(asked);
            try {
                const { groups, drop, refused, says } = await answerOf(session, message, asked);
                const changes = await takeOver(session, groups, drop, refused);
                // Of an entry that got in after a second look only the first try was refused.
                const left = refused.filter(({ entry }) => !changes.some(change => subjectKey(change.entry) === subjectKey(entry))).slice(0, SHOWN_REFUSALS);
                return { changes, ...(left.length ? { refused: left } : {}), says };
            } finally { asked.running = false; }
        }

        /** Asks a session in its own conversation. If its file is gone or was never written, the conversation begins with its
         *  stretch and what the wiki has from it. */
        async function answerOf(session, message, asked) {
            const { bookId: book, key, title, language, kind, course, evidence, sources } = session;
            const { evidence: tagged, index } = taggedOf(session), { wikiGroups } = readings(uid).get(book);
            const kept = await keptSession(book, key), citable = [...evidence];
            asked.call = kept?.id || null;
            const history = kept ? null : [
                { role: 'user', text: buildUnifiedChunkPrompt({ title, language, kind, course, evidence: tagged }) },
                { role: 'assistant', text: JSON.stringify({ wiki: { groups: writtenBy(session, wikiGroups) } }) }
            ];
            const talk = (prompt, meta) => run(prompt, {
                ...meta, ...(asked.call ? { session: asked.call } : { history }), tools: kept?.tools ?? true,
                emit: ({ call }) => { if (call) asked.call = call; }
            });
            const prompt = buildRemarkPrompt({ message, language, entries: articlesOf(wikiGroups).map(article => article.title) });
            return structured(talk, prompt, (data, reject) => {
                const { groups, drop } = listsIn(data), refused = [];
                return {
                    groups: wikiGroupsFrom(groups, citable, index, (problem, entry) => {
                        refused.push({ entry: clean(entry?.article || entry?.title), problem });
                        reject('wiki › groups', problem, entry);
                    }),
                    drop: list(drop).filter(item => item && typeof item === 'object'), refused, says: clean(data.say)
                };
            }, {
                label: `[${title} · ${t('server.callReading', { part: session.part, parts: session.parts })}]`, bookId: book, key, sources: citable, bookSources: sources, shell: libraryShell?.forBook(uid, book)
            }, { signal, repair: entries => buildRepairPrompt({ title, entries, language }) });
        }

        /** Puts what a session has answered into the wiki and returns the entries this changes. */
        async function takeOver(session, groups, drop, refused) {
            const { bookId: book, versionId: wiki, volume, key } = session;
            const before = readings(uid).get(book).wikiGroups;
            const gone = new Set(drop.flatMap(item => {
                const meant = meantBy(session, before, item);
                if (!meant.length) refused.push({ entry: clean(item.entry), problem: '"drop" does not point to one paragraph of this entry' });
                return meant.map(signOf);
            }));
            const edit = current => amended(current, groups, gone), changes = differences(before, edit(before));
            if (!changes.length) return changes;
            await interrupt();
            if (!wikiPages.open(uid, [{ bookId: book, versionId: wiki }]).length) rewrite.set(book, { bookId: book, versionId: wiki });
            library.amendWiki(uid, book, { key, edit, remark: { at: Date.now(), text } });
            return changes.map(change => {
                const { entry: title, isNew, gone: lost } = change;
                const again = rewrite.get(book) || { bookId: book, versionId: wiki, titles: [] };
                if (pageModel.removePage(uid, book, title) && again.titles) rewrite.set(book, { ...again, titles: [...again.titles, title] });
                let known = state.changed.find(item => item.bookId === book && item.title === title);
                if (known) known.gone = lost;
                else state.changed.push(known = { bookId: book, title, ...(volume ? { volume } : {}), ...(isNew ? { isNew } : {}), ...(lost ? { gone: lost } : {}) });
                // Sessions that write a new entry side by side have all written a new one, not only the first.
                return known.isNew ? { ...change, isNew: true } : change;
            });
        }

        const answered = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], details: {} });
        const kit = {
            system: REMARK_SYSTEM_PROMPT,
            tools: Type => [{
                name: 'find', label: 'Kitaplarda ara',
                description: 'Shows where names or words are printed in the books: how often in the stretch of each session, and which entries of the wiki bear them. With the id of one session in "session" also the passages of its stretch.',
                parameters: Type.Object({ words: Type.Array(Type.String()), session: Type.Optional(Type.String()) }),
                execute: async (_id, params) => answered(find(params))
            }, {
                name: 'ask_sessions', label: 'Okuma oturumlarına düzelttir',
                description: 'Tells one or more reading sessions what is missing or wrong. What they write is checked against the book and put into the wiki at once; returns for each session the entries that have changed and what it says.',
                parameters: Type.Object({ sessions: Type.Array(Type.String()), message: Type.String() }),
                execute: async (_id, params) => answered(await ask(params))
            }]
        };

        try {
            sessions = await sessionsOf(uid, parts, { limit, signal });
            if (!sessions.length) throw httpError(409, t('server.remarkNoSessions'));
            const docs = readings(uid), volumes = [...Map.groupBy(sessions, session => session.bookId)];
            const prompt = buildRemarkAgentPrompt({
                remark: text, open,
                books: volumes.map(([book, own]) => ({
                    ...(own[0].volume ? { volume: own[0].volume } : {}), title: own[0].title,
                    sessions: own.map(session => ({
                        session: session.id, ...(session.chapters.length ? { chapters: session.chapters } : {}),
                        entries: articlesOf(writtenBy(session, docs.get(book).wikiGroups)).map(({ title }) => title)
                    }))
                }))
            });
            state.answer = clean(await converse(kit, prompt, { label: `[${t('server.callRemark')}]`, bookId, emit: ({ call }) => { if (call) state.call = call; } }));
        } catch (error) {
            if (!signal.aborted) {
                state.error = error.statusCode ? error.message : textKey('server.remarkFailed');
                if (!error.statusCode) console.warn('[wiki-remarks]', error);
            }
        }
        if (signal.aborted) jobs.delete(uid);
        // The screen looks away once nothing is running, so the pages are being written by then.
        else await finish([...rewrite.values()]).catch(error => console.warn('[wiki-remarks]', error));
        state.running = false;
    }

    return {
        see,
        status(uid) {
            const job = jobs.get(uid);
            return job ? { ...job, ...(job.error ? { error: worded(job.error) } : {}) } : null;
        },
        dismiss(uid) { if (!jobs.get(uid)?.running) jobs.delete(uid); }
    };
}

module.exports = { createWikiRemarks };
