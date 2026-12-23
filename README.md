# Reader Buddy

[Türkçe özet](README.tr.md)

Reader Buddy is a web application for reading your own EPUB and PDF books. It keeps your place on every device, reads aloud, makes scanned pages searchable, and answers questions about a book with your reading position in mind.

SE 3355 Web Programming, final project. The interface itself shows the app's working name, *Ink Reader*, and is available in Turkish and English.

![Library with book covers](docs/screenshots/library.png)

| Reader | Search in the book |
| --- | --- |
| ![Reader](docs/screenshots/reader.png) | ![Search results next to the text](docs/screenshots/reader-search.png) |
| **Reading settings** | **Notes from all books** |
| ![Settings panel](docs/screenshots/reader-settings.png) | ![Notes page](docs/screenshots/notes.png) |
| **Wiki page before a wiki is made** | **Admin panel** |
| ![Wiki page](docs/screenshots/wiki.png) | ![Admin panel](docs/screenshots/admin.png) |

<p>
  <img src="docs/screenshots/phone-library.png" alt="Library on a phone" width="260">
  <img src="docs/screenshots/phone-reader.png" alt="Reader on a phone" width="260">
</p>

The screenshots come from a local test server with short public-domain excerpts and covers drawn for this purpose.

## Features

- **Library.** Upload EPUB, PDF, HTML and HTMLZ files. Covers, list and series views, shelves, a to-read list, search and sorting.
- **Reading.** Scrolling or page-by-page layout, themes, fonts and spacing kept per device, table of contents, full-text search, one bookmark per book.
- **Same place on every device.** Each saved position has a revision number. An old tab cannot overwrite a newer position; the server answers `409` instead.
- **Notes.** Select a sentence, write a note, return to it later. The Notes page lists the notes from all books.
- **Listening.** Read-aloud with word and paragraph highlighting. A Chrome/Edge extension uses the same code on other websites.
- **Scanned PDFs.** Pages without text go through OCR in a background queue. The result is a searchable PDF, which can also be turned into an EPUB.
- **Chat.** Ask about the open book. The assistant is told where you are and instructed not to reveal later events. This is an instruction to a language model, not a hard guarantee.
- **Characters and wiki.** Talk to a character from a book, or generate a wiki and a concept map of people, places and ideas. In fiction, the wiki view shows only what happens up to your position.
- **Accounts and administration.** Firebase sign-in, each user sees only their own books, and administrators can see usage and close or delete accounts.

Chat, characters and wiki need an AI account that the user connects. The rest works without one.

## Architecture

```mermaid
flowchart LR
    Browser["Browser<br/>React, Vite, Tailwind CSS<br/>and reader-core"]
    Firebase["Firebase Auth"]
    Nginx["nginx<br/>HTTPS"]

    subgraph Server["Node.js / Express"]
        direction TB
        Routes --> Middleware["Middleware<br/>auth, ownership, rate limits"]
        Middleware --> Controllers
        Controllers --> Services
        Controllers --> Models
        Services --> Models
    end

    DB[("SQLite<br/>reader.db")]
    Files[("Book files<br/>and covers")]
    AI["AI providers"]
    Speech["Online speech service"]
    OCR["OCR workers<br/>separate processes"]

    Browser -->|sign in| Firebase
    Browser -->|ID token| Nginx --> Routes
    Middleware -->|public signing keys| Firebase
    Models --> DB
    Controllers --> Files
    Services --> AI
    Controllers --> Speech
    Controllers --> OCR
```

A request passes through a route, the middleware and a controller. Services hold the longer operations and models hold most of the SQLite access. Local use skips nginx: the browser talks to Express directly.

Example, renaming a book with `PATCH /api/books/:id`: `routes/books.routes.js` → `middleware/auth.middleware.js` → `controllers/books.controller.js` → `models/book.model.js`. A book that belongs to someone else returns `404`, the same as a book that does not exist.

## Technology

| Area | Used |
| --- | --- |
| Frontend | React 19, Vite 6, Tailwind CSS 4, Lucide icons |
| Reader | Plain JavaScript modules in `reader-core/`, PDF.js, JSZip |
| Backend | Node.js, Express 4, Multer |
| Database | SQLite through `node:sqlite` |
| Authentication | Firebase Authentication; tokens are verified on the server |
| AI | Pi packages, Antigravity CLI, just-bash for the sandboxed library terminal, QMD or SQLite FTS5 for vault search |
| OCR and PDF output | Tesseract, PP-OCR, GLM-OCR, pdf-lib, KaTeX |
| Speech | `msedge-tts` and the browser's own voices |
| Hosting | nginx and systemd on an Ubuntu virtual machine (Azure), GitHub Actions |
| Tests | Node.js test runner, Puppeteer |

## Folders

```text
frontend/        React interface: pages, components, hooks, services, translations
reader-core/     Reader shared by every version: pagination, position, notes, speech, wiki
local/           Express server
  src/routes/ controllers/ services/ models/ middleware/ config/ utils/
  text-layer/    OCR pipeline
vps/             Server entry point, nginx example, install script
compute/         Optional OCR worker for a home computer with a GPU
extension/       Chrome/Edge read-aloud extension
tests/           Browser tests and reader-core tests
docs/            API reference, design notes, commit history
```

## Run it locally

You need Node.js 22.19 or later in the 22.x line, or Node.js 24 or later, and npm. Run these from the repository root:

```bash
npm --prefix local ci
npm --prefix frontend ci
npm --prefix frontend run build
npm --prefix local start
```

Open <http://localhost:3000>. No Firebase project, API key or `.env` file is required: without Firebase settings the server runs in single-user mode and stores books in `local/uploads/` and `local/reader.db`. The installed packages take about 1.4 GB.

In this mode there is no sign-in, and by default the server also accepts connections from your local network. To limit it to your own computer:

```bash
HOST=127.0.0.1 npm --prefix local start
```

Optional settings:

```bash
cp local/.env.example local/.env
```

- Fill in the `FIREBASE_*` values to turn on accounts.
- Add `ADMIN_UIDS=local_user` to open the admin panel at `/admin` in single-user mode.
- `npm --prefix local run ai:setup` installs the AI tools; accounts are then connected in the app.
- `npm --prefix local run ocr:setup` prepares the Python environment for OCR. Tesseract is installed separately; see [local/README.md](local/README.md).

For frontend work, keep the server running and start `npm --prefix frontend run dev`, then open <http://localhost:5173>.

## REST API

All addresses are under `/api`. Errors have one shape: `{ "error": "message" }`.

| Request | Purpose |
| --- | --- |
| `GET /api/books` | List your books |
| `POST /api/books` | Upload a book |
| `GET /api/books/:id` | Read one book |
| `PATCH /api/books/:id` | Change its title, cover, type or shelf |
| `DELETE /api/books/:id` | Delete it with its files |
| `PUT /api/books/:id/progress` | Save the reading position |
| `GET`, `POST /api/books/:id/notes` | List or add notes |
| `PATCH`, `DELETE /api/books/:id/notes/:noteId` | Edit or delete a note |
| `GET /api/books/:id/search?q=` | Search in a book |
| `POST /api/books/:id/text-layer` | Queue OCR; returns `202` |

The full reference, with status codes and request bodies, is [docs/api.md](docs/api.md) (in Turkish).

## Tests

```bash
npm --prefix local test              # server and shared modules
npm --prefix local run test:reader   # reader and extension in a real browser
```

The first command covers account and ownership rules, the API, the job queue, search, PDF and EPUB processing and reading positions. The second needs Chromium, which Puppeteer downloads during installation.

## Deployment

In the private development repository, a merge to `main` starts [deploy.yml](.github/workflows/deploy.yml). GitHub Actions sends the commit to the virtual machine over SSH, installs packages, builds the frontend and runs [install-release.sh](vps/install-release.sh). The server details are GitHub secrets.

In this public copy the workflow can only be started by hand, and no secrets are set. The Azure setup, releases and rollback are described in [docs/deployment.md](docs/deployment.md). Server settings are in [vps/README.md](vps/README.md).

## Team

| Member | Work |
| --- | --- |
| Hüseyin Emre Kurban | Reader core, OCR, AI and wiki |
| İrem Şura Erkan | Deployment, CI/CD, Turkish and English interface, report and slides |
| Melih Kırcalı | Notes, shelves and in-app guide |

## Change tracking

- [günlük.md](günlük.md) is the project journal, in Turkish. An entry is required before every push: what was asked, what changed, why, which tests ran and what is still open.
- [docs/commit-history.md](docs/commit-history.md) lists the commits of the private repository. The original Git history contains private deployment configuration, so it is provided as a file.
- [docs/agents/incident-log.md](docs/agents/incident-log.md) records bugs with their cause, fix and verification.
- [AGENTS.md](AGENTS.md) holds the working rules for the AI coding assistants used in the project.

## License

[MIT](LICENSE). Bundled fonts and libraries keep their own licenses, stored next to them in `local/text-layer/fonts/` and `reader-core/libs/`.
