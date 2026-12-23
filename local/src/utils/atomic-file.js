'use strict';

// Atomic temp-write + rename helpers so interrupted writes never leave partial files.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function tempPath(destination) {
    return path.join(path.dirname(destination), `.${path.basename(destination)}.${crypto.randomUUID()}.tmp`);
}

async function writeAtomic(destination, data, { mkdir = false, beforeRename = null } = {}) {
    if (mkdir) await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    const temporary = tempPath(destination);
    try {
        await fs.promises.writeFile(temporary, data);
        if (beforeRename) await beforeRename(temporary);
        await fs.promises.rename(temporary, destination);
    } finally {
        await fs.promises.rm(temporary, { force: true });
    }
}

function writeAtomicSync(destination, data, { mkdir = false } = {}) {
    if (mkdir) fs.mkdirSync(path.dirname(destination), { recursive: true });
    const temporary = tempPath(destination);
    try {
        fs.writeFileSync(temporary, data);
        fs.renameSync(temporary, destination);
    } finally {
        fs.rmSync(temporary, { force: true });
    }
}

module.exports = { writeAtomic, writeAtomicSync };
