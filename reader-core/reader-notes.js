import { live, t } from '../frontend/src/i18n/index.js';
import { bookErrorMessage } from './book-resources.js';
import { enableBackdropClose } from './epub-object-view.js';

export function createReaderNotes({ byId, platform, content, currentBook, capture, describe, jump }) {
    const modal = byId('book-notes-modal');
    const toggle = byId('book-notes-toggle');
    const add = byId('reader-note-add');
    const form = byId('book-note-form');
    const quote = byId('book-note-quote');
    const text = byId('book-note-text');
    const status = byId('book-notes-status');
    const empty = byId('book-notes-empty');
    const list = byId('book-notes-list');
    const submit = form.querySelector('[type="submit"]');
    let draft;
    let revision = 0;

    function selectionRange() {
        const selection = document.getSelection();
        const range = selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0);
        return range && content.contains(range.startContainer) && content.contains(range.endContainer) ? range : null;
    }

    function syncSelection() {
        add.hidden = !platform.createNote || !currentBook() || modal.open || !selectionRange();
    }
    document.addEventListener('selectionchange', syncSelection);
    add.addEventListener('pointerdown', event => event.preventDefault());

    function renderNotes(notes) {
        empty.hidden = notes.length > 0 || !form.hidden;
        list.replaceChildren(...notes.map(note => {
            const item = document.createElement('li');
            const button = document.createElement('button');
            button.type = 'button';
            const location = document.createElement('span');
            location.className = 'book-notes-location';
            location.textContent = describe(note.position);
            const excerpt = document.createElement('span');
            excerpt.className = 'book-notes-excerpt';
            excerpt.textContent = `“${note.quote}”`;
            const body = document.createElement('span');
            body.className = 'book-notes-text';
            body.textContent = note.text;
            button.append(location, excerpt, body);
            button.addEventListener('click', () => {
                modal.close();
                void jump(note.position);
            });
            item.append(button);
            return item;
        }));
    }

    async function refresh(id, token) {
        try {
            const notes = await platform.listNotes(id);
            if (token === revision && modal.open && id === currentBook()) renderNotes(notes);
        } catch (error) {
            if (token === revision && modal.open) status.textContent = bookErrorMessage(error);
        }
    }

    function open() {
        const id = currentBook();
        if (!id || !platform.listNotes || modal.open) return;
        const range = selectionRange();
        draft = range && capture(range);
        const token = ++revision;
        form.hidden = !draft;
        form.reset();
        submit.disabled = false;
        quote.textContent = draft ? `“${draft.quote}”` : '';
        list.replaceChildren();
        empty.hidden = true;
        live(status, 'textContent', () => range && !draft ? t('notes.selectLess') : '');
        modal.showModal();
        add.hidden = true;
        if (draft) text.focus();
        void refresh(id, token);
    }
    toggle.addEventListener('click', open);
    add.addEventListener('click', open);
    toggle.hidden = !platform.listNotes;
    byId('book-notes-close').addEventListener('click', () => modal.close());
    enableBackdropClose(modal);
    modal.addEventListener('close', () => {
        if (modal.open) return;
        draft = null;
        revision++;
        syncSelection();
    });

    form.addEventListener('submit', async event => {
        event.preventDefault();
        const id = currentBook();
        const body = text.value.trim();
        if (!id || !draft || !body || submit.disabled) return;
        const token = ++revision;
        submit.disabled = true;
        live(status, 'textContent', () => t('common.saving'));
        try {
            await platform.createNote(id, { ...draft, text: body });
            if (token !== revision || id !== currentBook() || !modal.open) return;
            draft = null;
            form.hidden = true;
            form.reset();
            document.getSelection()?.removeAllRanges();
            live(status, 'textContent', () => t('notes.saved'));
            await refresh(id, token);
            if (token === revision) list.querySelector('button')?.focus();
        } catch (error) {
            if (token === revision && modal.open) status.textContent = bookErrorMessage(error);
        } finally {
            if (token === revision) submit.disabled = false;
        }
    });

    return {
        get open() { return modal.open; },
        reset() {
            revision++;
            if (modal.open) modal.close();
            draft = null;
            add.hidden = true;
        }
    };
}

export function createLibraryNotes({ byId, load, updateNote, deleteNote, openNote }) {
    const view = byId('library-notes-view');
    const filters = byId('library-notes-filters');
    const shelf = byId('library-notes-shelf');
    const book = byId('library-notes-book');
    const status = byId('library-notes-status');
    const list = byId('library-notes-list');
    const heading = byId('library-notes-title');
    const dialog = byId('library-note-dialog');
    const title = byId('library-note-dialog-title');
    const quotePreview = byId('library-note-action-quote');
    const editField = byId('library-note-edit-field');
    const editText = byId('library-note-edit-text');
    const confirmDelete = byId('library-note-delete-confirm');
    const actionStatus = byId('library-note-action-status');
    const cancel = byId('library-note-action-cancel');
    const submit = byId('library-note-action-submit');
    let request;
    let action;
    let notes = [];
    let shelfNames = new Map();

    function updateOptions(select, items) {
        const value = select.value;
        select.replaceChildren(select.options[0], ...items.map(([id, name]) => new Option(name, id)));
        if (items.some(([id]) => id === value)) select.value = value;
    }

    function render(message = '') {
        const shelfNotes = shelf.value ? notes.filter(note => note.libraryShelfId === shelf.value) : notes;
        const books = new Map(shelfNotes.map(note => [note.libraryBookId, note.bookTitle]));
        updateOptions(book, [...books].sort(([, a], [, b]) => a.localeCompare(b, 'tr', { numeric: true })));
        const visible = book.value ? shelfNotes.filter(note => note.libraryBookId === book.value) : shelfNotes;
        filters.hidden = !notes.length;
        const emptyMessage = !notes.length ? status.dataset.empty : !visible.length ? status.dataset.noMatch : '';
        status.textContent = [message, emptyMessage].filter(Boolean).join(' ');
        list.replaceChildren(...visible.map((note, index) => {
            const item = document.createElement('li');
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'library-note-source';
            const location = document.createElement('span');
            location.className = 'library-note-location';
            live(location, 'textContent', () => [note.bookTitle, t('common.page', { page: note.position.globalPage }), shelfNames.get(note.libraryShelfId)]
                .filter(Boolean).join(' · '));
            const body = document.createElement('span');
            body.className = 'book-notes-text';
            body.textContent = note.text;
            const quote = document.createElement('span');
            quote.className = 'book-notes-excerpt';
            quote.textContent = '“' + note.quote + '”';
            button.append(location, body, quote);
            button.addEventListener('click', () => void openNote(note.bookId, note.position));
            item.append(button);
            if (updateNote && deleteNote) {
                const actions = document.createElement('div');
                actions.className = 'library-note-actions';
                for (const kind of ['edit', 'delete']) {
                    const control = document.createElement('button');
                    control.type = 'button';
                    control.textContent = list.dataset[kind];
                    control.onclick = () => openAction(kind, note, index);
                    actions.append(control);
                }
                item.append(actions);
            }
            return item;
        }));
    }

    shelf.addEventListener('change', () => render());
    book.addEventListener('change', () => render());

    function openAction(kind, note, index) {
        action = { kind, note, index };
        const deleting = kind === 'delete';
        title.textContent = title.dataset[kind];
        quotePreview.textContent = '“' + note.quote + '”';
        editField.hidden = deleting;
        editText.value = deleting ? '' : note.text;
        confirmDelete.hidden = !deleting;
        submit.textContent = submit.dataset[kind];
        dialog.dataset.action = kind;
        actionStatus.textContent = '';
        editText.disabled = cancel.disabled = submit.disabled = false;
        dialog.showModal();
        (deleting ? cancel : editText).focus();
    }

    cancel.addEventListener('click', () => dialog.close());
    enableBackdropClose(dialog, () => { if (!submit.disabled) dialog.close(); });
    dialog.addEventListener('cancel', event => { if (submit.disabled) event.preventDefault(); });
    byId('library-note-action-form').addEventListener('submit', async event => {
        event.preventDefault();
        if (!action || submit.disabled) return;
        const { kind, note, index } = action;
        const deleting = kind === 'delete';
        const text = editText.value.trim();
        if (!deleting && !text) {
            actionStatus.textContent = submit.dataset.empty;
            editText.focus();
            return;
        }
        const { signal } = request;
        editText.disabled = cancel.disabled = submit.disabled = true;
        actionStatus.textContent = '';
        try {
            if (deleting) {
                await deleteNote(note.bookId, note.id, signal);
                if (signal.aborted) return;
                notes = notes.filter(item => item.id !== note.id);
            } else {
                const updated = await updateNote(note.bookId, note.id, text, signal);
                if (signal.aborted) return;
                notes = notes.map(item => item.id === note.id ? { ...item, text: updated.text } : item);
            }
            dialog.close();
            render(deleting ? submit.dataset.deleted : submit.dataset.edited);
            (list.children[Math.min(index, list.children.length - 1)]?.querySelector('button') || heading).focus();
        } catch (error) {
            if (!signal.aborted) actionStatus.textContent = bookErrorMessage(error);
        } finally {
            if (!signal.aborted) editText.disabled = cancel.disabled = submit.disabled = false;
        }
    });

    function close() {
        request?.abort();
        if (dialog.open) dialog.close();
        action = null;
        editText.value = quotePreview.textContent = '';
        view.hidden = filters.hidden = true;
        list.replaceChildren();
        notes = [];
        shelfNames.clear();
    }

    return {
        async open() {
            close();
            const { signal } = request = new AbortController();
            view.hidden = false;
            status.textContent = status.dataset.loading;
            try {
                const result = await load(signal);
                if (signal.aborted) return;
                notes = result.notes;
                shelfNames = new Map(result.shelves.map(({ id, name }) => [id, name]));
                updateOptions(shelf, [...shelfNames]);
                render();
            } catch (error) {
                if (!signal.aborted) status.textContent = bookErrorMessage(error);
            }
        },
        close,
        reset() {
            close();
            updateOptions(shelf, []);
            updateOptions(book, []);
        }
    };
}
