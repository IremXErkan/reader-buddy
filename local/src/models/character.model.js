'use strict';
// Book characters a reader has met in chat: their voice and drawn frames.

const { httpError } = require('../utils/http-error');
const { transaction } = require('../config/database');
const { t } = require('../utils/locale');

const FRAMES = ['idle', 'talk', 'blink'];
const STYLES = ['svg', 'image'];

function createCharacterModel(db) {
    const get = db.prepare('SELECT id, scope, name, gender, voice FROM reader_characters WHERE uid = ? AND id = ?');
    const list = db.prepare(`SELECT c.id, c.scope, c.name, c.gender, c.voice, group_concat(a.style) AS styles
        FROM reader_characters c LEFT JOIN reader_character_art a ON a.character_id = c.id WHERE c.uid = ? GROUP BY c.id`);
    const insert = db.prepare('INSERT OR IGNORE INTO reader_characters (id, uid, scope, name, created_at) VALUES (?, ?, ?, ?, ?)');
    const setVoice = db.prepare('UPDATE reader_characters SET voice = ? WHERE uid = ? AND id = ?');
    const setGender = db.prepare('UPDATE reader_characters SET gender = COALESCE(gender, ?) WHERE id = ?');
    const putArt = db.prepare(`INSERT OR REPLACE INTO reader_character_art (character_id, style, mime, idle, talk, blink, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const getArt = db.prepare('SELECT mime, idle, talk, blink FROM reader_character_art WHERE character_id = ? AND style = ?');
    const forget = db.prepare('DELETE FROM reader_characters WHERE uid = ?');

    const owned = (uid, id) => {
        const row = typeof id === 'string' && get.get(uid, id);
        if (!row) throw httpError(404, t('server.noCharacter'));
        return { ...row };
    };
    const styleOf = style => {
        if (!STYLES.includes(style)) throw httpError(400, t('server.badDrawStyle'));
        return style;
    };

    return {
        get: owned,
        list: uid => list.all(uid).map(({ styles, ...row }) => ({ ...row, art: styles ? styles.split(',') : [] })),
        ensure(uid, { id, scope, name }) {
            insert.run(id, uid, scope, name, Date.now());
            return owned(uid, id);
        },
        setVoice(uid, id, voice) {
            owned(uid, id);
            setVoice.run(voice, uid, id);
            return owned(uid, id);
        },
        saveArt(uid, id, style, { mime, frames, gender = null }) {
            styleOf(style);
            owned(uid, id);
            transaction(db, () => {
                putArt.run(id, style, mime, ...FRAMES.map(name => frames[name]), Date.now());
                setGender.run(gender, id);
            });
            return owned(uid, id);
        },
        /** { idle, talk, blink } as data addresses. */
        art(uid, id, style) {
            owned(uid, id);
            const row = getArt.get(id, styleOf(style));
            if (!row) throw httpError(404, t('server.noDrawing'));
            return Object.fromEntries(FRAMES.map(name => [name, `data:${row.mime};base64,${Buffer.from(row[name]).toString('base64')}`]));
        },
        forget: uid => forget.run(uid)
    };
}

module.exports = { createCharacterModel };
