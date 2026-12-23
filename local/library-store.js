'use strict';

// Compatibility entry & CLI backup script (`node local/library-store.js --backup <DATA_DIR> <file>`)
// delegating to the MVC database config and Book model.

const path = require('node:path');
const { openDatabase, transaction, backup } = require('./src/config/database');
const { createBookStore, openLibraryStore } = require('./src/models/book.model');

module.exports = { openDatabase, transaction, createBookStore, openLibraryStore, backup };

if (require.main === module) {
    const [command, dataDir, destination] = process.argv.slice(2);
    if (command === '--backup' && dataDir && destination) {
        backup(path.resolve(dataDir), destination);
        console.log(`reader.db copied to ${destination}`);
    } else {
        console.error('node local/library-store.js --backup <DATA_DIR> <file>');
        process.exit(2);
    }
}
