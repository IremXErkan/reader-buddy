import { useEffect } from 'react';
import { useReaderBootstrap } from '../hooks/useReaderBootstrap.js';
import { AuthModal } from '../components/auth/AuthModal.jsx';
import { Navbar } from '../components/layout/Navbar.jsx';
import { LibraryGrid } from '../components/library/LibraryGrid.jsx';
import { LibraryNotes } from '../components/library/LibraryNotes.jsx';
import { BookEditModal } from '../components/library/BookEditModal.jsx';
import { ExtensionModal } from '../components/library/ExtensionModal.jsx';
import { WikiWorkspace } from '../components/wiki/WikiWorkspace.jsx';
import { CallsWorkspace } from '../components/calls/CallsWorkspace.jsx';
import { ReaderWorkspace } from '../components/reader/ReaderWorkspace.jsx';
import { TocSidebar } from '../components/reader/TocSidebar.jsx';
import { SettingsSidebar } from '../components/reader/SettingsSidebar.jsx';
import { TtsPlayer } from '../components/reader/TtsPlayer.jsx';
import { BookmarkModal } from '../components/reader/BookmarkModal.jsx';
import { BookNotesModal } from '../components/reader/BookNotesModal.jsx';
import { PageJumpModal } from '../components/reader/PageJumpModal.jsx';
import { AiChatDrawer } from '../components/chat/AiChatDrawer.jsx';
import { t } from '/frontend/src/i18n/index.js';

export function ReaderShellPage() {
    useEffect(() => {
        document.title = t('brand');
        document.body.removeAttribute('data-page');
    }, []);

    useReaderBootstrap(true);

    return (
        <>
            <AuthModal />
            <div id="library-view" style={{ display: 'none' }}>
                <Navbar />
                <LibraryGrid />
                <LibraryNotes />
                <WikiWorkspace />
                <CallsWorkspace />
            </div>
            <ReaderWorkspace />
            <TocSidebar />
            <SettingsSidebar />
            <TtsPlayer />
            <ExtensionModal />
            <BookmarkModal />
            <BookNotesModal />
            <PageJumpModal />
            <BookEditModal />
            <AiChatDrawer />
        </>
    );
}
