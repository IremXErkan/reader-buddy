'use strict';
// More than one account of a provider. The one in use lives where every caller looks for it (`auth.json`, `antigravity/`);
// the others wait in `accounts/<provider>/<number>/` until the reader puts one of them in its place.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { specFor } = require('../registry.service');
const acpProvider = require('./acp-provider.service');

const MAX_ACCOUNTS = 4;
const GEMINI_FILES = ['antigravity', 'gemini-mode.txt'];

const homeOf = (piHome, id) => path.join(piHome, 'accounts', id);
const slotOf = (piHome, id, number) => path.join(homeOf(piHome, id), String(number));
const authFile = piHome => path.join(piHome, 'auth.json');
const readText = file => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; } };
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const readNumber = file => Number(readText(file)) || 1;

function waiting(piHome, id) {
    try {
        return fs.readdirSync(homeOf(piHome, id)).map(Number).filter(n => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
    } catch { return []; }
}

/** Who an account belongs to, as far as its files tell. */
const ownerOf = (credential, folder) => readText(path.join(folder, 'antigravity', 'linked')) || credential?.accountId || credential?.email || null;
const activeOwner = (piHome, id) => ownerOf(readJson(authFile(piHome))?.[specFor(id).piProvider], id === 'gemini' ? piHome : homeOf(piHome, id));
const slotOwner = (piHome, id, number) => ownerOf(readJson(path.join(slotOf(piHome, id, number), 'credential.json')), slotOf(piHome, id, number));
const named = (number, owner) => ({ number, ...(owner?.includes('@') ? { name: owner } : {}) });

/** The number of the account in use and the ones that wait. */
function list(piHome, id) {
    return {
        account: named(readNumber(path.join(homeOf(piHome, id), 'current')), activeOwner(piHome, id)),
        others: waiting(piHome, id).map(number => named(number, slotOwner(piHome, id, number)))
    };
}

/** Changes `auth.json` under the lock that Pi itself writes it with. */
async function editAuth(piHome, edit) {
    // The package keeps this class to itself: it is read from its file, wherever the package is installed.
    const file = module.paths.map(folder => path.join(folder, '@earendil-works', 'pi-coding-agent', 'dist', 'core', 'auth-storage.js')).find(fs.existsSync);
    const { FileAuthStorageBackend } = await import(pathToFileURL(file).href);
    await new FileAuthStorageBackend(authFile(piHome)).withLockAsync(async content => {
        const data = content?.trim() ? JSON.parse(content) : {};
        await edit(data);
        return { next: JSON.stringify(data, null, 2) };
    });
}

/** Sets the account in use aside and leaves its place empty. */
async function park(piHome, id) {
    const { account: { number } } = list(piHome, id), slot = slotOf(piHome, id, number), key = specFor(id).piProvider;
    await fsp.mkdir(slot, { recursive: true, mode: 0o700 });
    if (fs.existsSync(authFile(piHome))) await editAuth(piHome, async data => {
        if (!data[key]) return;
        await fsp.writeFile(path.join(slot, 'credential.json'), JSON.stringify(data[key]), { mode: 0o600 });
        delete data[key];
    });
    if (id === 'gemini') for (const name of GEMINI_FILES) {
        if (fs.existsSync(path.join(piHome, name))) await fsp.rename(path.join(piHome, name), path.join(slot, name));
    }
    acpProvider.invalidateStatusCache(piHome);
    const numbers = new Set(waiting(piHome, id));
    let next = 1;
    while (numbers.has(next)) next++;
    await fsp.writeFile(path.join(homeOf(piHome, id), 'current'), String(next), { mode: 0o600 });
    return number;
}

/** Puts a waiting account into the empty place. */
async function bring(piHome, id, number) {
    const slot = slotOf(piHome, id, number), credential = readJson(path.join(slot, 'credential.json'));
    if (credential) await editAuth(piHome, data => { data[specFor(id).piProvider] = credential; });
    if (id === 'gemini') for (const name of GEMINI_FILES) {
        if (!fs.existsSync(path.join(slot, name))) continue;
        await fsp.rm(path.join(piHome, name), { recursive: true, force: true, maxRetries: 3 });
        await fsp.rename(path.join(slot, name), path.join(piHome, name));
    }
    await fsp.writeFile(path.join(homeOf(piHome, id), 'current'), String(number), { mode: 0o600 });
    await drop(piHome, id, number);
    acpProvider.invalidateStatusCache(piHome);
}

const drop = (piHome, id, number) => fsp.rm(slotOf(piHome, id, number), { recursive: true, force: true, maxRetries: 3 });

/** Whether the account in use is one of the waiting ones too. */
function isDouble(piHome, id) {
    const owner = activeOwner(piHome, id);
    return !!owner && waiting(piHome, id).some(number => slotOwner(piHome, id, number) === owner);
}

module.exports = { MAX_ACCOUNTS, list, park, bring, drop, isDouble };
