// The "…" on a library card edits the book's name, cover and library type.
import { live, t } from '../frontend/src/i18n/index.js';
import { bookErrorMessage } from './book-resources.js';
import { enableBackdropClose } from './epub-object-view.js';

/** Returns open(book, coverUrl); onSaved() runs after a saved change (the library is read again). */
export function createBookEditor({ byId, platform, shelves, onSaved }) {
    const bookEditModal = byId('book-edit-modal');
    const bookEditForm = byId('book-edit-form');
    const bookEditName = byId('book-edit-name');
    const bookEditType = byId('book-edit-type');
    const bookEditShelf = byId('book-edit-shelf');
    const bookEditToRead = byId('book-edit-to-read');
    const noShelf = bookEditShelf.options[0];
    const bookEditCover = byId('book-edit-cover');
    const bookEditFile = byId('book-edit-cover-file');
    const bookEditRemove = byId('book-edit-cover-remove');
    const bookEditStatus = byId('book-edit-status');
    let bookEdit = null;   // { book, cover: File | null (removed) | undefined (kept), preview: object URL }
    function showEditCover(url) {
        bookEditCover.hidden = bookEditRemove.hidden = !url;
        if (url) bookEditCover.src = url;
        else bookEditCover.removeAttribute('src');
    }
    function openBookEdit(book, coverUrl) {
        bookEdit = { book, cover: undefined, preview: null };
        bookEditName.value = book.title;
        bookEditType.value = book.libraryType || '';
        if (bookEditType.selectedIndex < 0) bookEditType.value = '';
        bookEditShelf.replaceChildren(noShelf, ...shelves().map(shelf => new Option(shelf.name, shelf.id)));
        bookEditShelf.value = book.libraryShelfId || '';
        if (bookEditShelf.selectedIndex < 0) bookEditShelf.value = '';
        bookEditToRead.checked = Boolean(book.libraryToRead);
        bookEditFile.value = '';
        bookEditStatus.textContent = '';
        showEditCover(coverUrl);
        bookEditModal.showModal();
        bookEditName.select();
    }
    bookEditModal.addEventListener('close', () => {
        if (bookEdit?.preview) URL.revokeObjectURL(bookEdit.preview);
        bookEdit = null;
    });
    byId('book-edit-close').addEventListener('click', () => bookEditModal.close());
    enableBackdropClose(bookEditModal);
    bookEditFile.addEventListener('change', () => {
        const file = bookEditFile.files[0];
        if (!file || !bookEdit) return;
        if (!file.type.startsWith('image/')) {
            live(bookEditStatus, 'textContent', () => t('bookEdit.pickImage'));
            bookEditFile.value = '';
            return;
        }
        if (bookEdit.preview) URL.revokeObjectURL(bookEdit.preview);
        bookEdit.cover = file;
        bookEdit.preview = URL.createObjectURL(file);
        bookEditStatus.textContent = '';
        showEditCover(bookEdit.preview);
    });
    bookEditRemove.addEventListener('click', () => {
        if (!bookEdit) return;
        bookEdit.cover = null;
        bookEditFile.value = '';
        showEditCover(null);
    });
    bookEditForm.addEventListener('submit', async event => {
        event.preventDefault();
        if (!bookEdit) return;
        const title = bookEditName.value.trim();
        if (!title) {
            live(bookEditStatus, 'textContent', () => t('server.noTitle'));
            return;
        }
        const submit = bookEditForm.querySelector('[type="submit"]');
        submit.disabled = true;
        live(bookEditStatus, 'textContent', () => t('common.saving'));
        try {
            const libraryType = bookEditType.value;
            const libraryShelfId = bookEditShelf.value;
            const libraryToRead = bookEditToRead.checked;
            await platform.updateBook(bookEdit.book, {
                title, cover: bookEdit.cover,
                libraryType: libraryType === (bookEdit.book.libraryType || '') ? undefined : libraryType,
                libraryShelfId: libraryShelfId === (bookEdit.book.libraryShelfId || '') ? undefined : libraryShelfId,
                libraryToRead: libraryToRead === Boolean(bookEdit.book.libraryToRead) ? undefined : libraryToRead
            });
            bookEditModal.close();
            await onSaved();
        } catch (error) {
            live(bookEditStatus, 'textContent', () => t('bookEdit.saveFailed', { error: bookErrorMessage(error) }));
        } finally {
            submit.disabled = false;
        }
    });
    return openBookEdit;
}
