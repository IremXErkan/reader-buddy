'use strict';

const fs = require('node:fs');

function createBookDeletionService({
    books,
    bookSearch,
    textLayers,
    layoutQueue,
    bookContent,
    pdfText,
    diskUsage,
    onBookDeleted = null
}) {
    async function deleteBookRecord(book) {
        bookSearch.forget(book.id);
        let usage = await diskUsage.bookUsage(book).catch(() => ({ ...diskUsage.NO_USAGE }));
        if (!books.remove(book)) return usage;

        // A PDF's text-layer PDF and EPUB are derived from it and go with it.
        for (const edition of books.editions(book.id)) {
            usage = diskUsage.addUsage(usage, await deleteBookRecord(edition));
        }

        textLayers.forget(book.id);
        const layoutDeletion = layoutQueue.deleteBook(book.id);
        bookContent.forgetMetadata(book.id);
        await layoutDeletion;
        await pdfText.deleteBookCache(book.id);

        try {
            const archive = bookContent.getBookArchivePath(book);
            if (archive) bookContent.epubArchives.forget(archive);
            if (archive) await fs.promises.rm(archive, { force: true });
            const cover = diskUsage.coverPathOf(book);
            if (cover) await fs.promises.rm(cover, { force: true });
        } catch (error) {
            console.warn('Dosya silinemedi:', error.message);
        }

        if (book.userId && typeof onBookDeleted === 'function') {
            Promise.resolve(onBookDeleted(book)).catch(() => {});
        }
        return usage;
    }

    return { deleteBookRecord };
}

module.exports = { createBookDeletionService };
