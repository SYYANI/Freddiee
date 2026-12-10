# Repository guide

Freddie Cross-Platform is an Electron 44 + React 18 + TypeScript application.

- `shared/`: IPC/domain contracts used by all processes.
- `electron/main/`: privileged persistence, imports, AI, process, and protocol services.
- `electron/preload/`: the only renderer bridge; keep it narrow and typed.
- `src/`: sandboxed React interface.
- `tests/`: Node-side service tests.

Preserve the security invariants in `docs/ARCHITECTURE.md`. The browser clipper (`electron/main/clipperServer.ts`) shares its API, port and clip rules with native Freddie (`../read-paper`, `BrowserClipperServer.swift` / `BrowserClipImporter.swift`) because one extension serves both; change them together. A save answers with `openURL`, the link the extension opens: on macOS this app uses its own `freddie-general://` scheme and does not claim `readpaper://` at launch, so a Mac with both apps opens each clip in the app that saved it. Library sync (`electron/main/sync/`) is a port of native Freddie's `LibrarySync` and shares its server (`../freddie-sync-server`), protocol and documents: documents this app writes must stay byte-identical to Swift's encoder (check with `tests/fixtures/sync/swift-documents.json`), unchanged records must keep their received bytes, and changes to record kinds, document fields, merge rules or synced folders go into both apps and the server's protocol notes together. There is no default sync server. Synced data is stored in native Freddie's formats rather than translated: `Resources/` page resources, `assets/` writing images, native annotation sidecars, native `TranslationSegment` caches and cache identities; follow native Freddie when these change instead of adding a mapping. Do not expose arbitrary filesystem paths, generic IPC, raw secrets, or shell execution to the renderer. Add persisted fields through a monotonic store migration. Use atomic replacement for user-authored data and translation outputs.

Visual hierarchy follows native Freddie (`../read-paper`, `LiquidGlassStyle.swift`; the rule is spelled out in its AGENTS.md): black means an action, the accent color means state. In-flow buttons use `Button` (`.button`): one `prominent` near-black pill per group, the rest light pills, `destructive` for red text; the accent stays on selection, progress and focus, never on a button. `glass` buttons are only for notices floating over the document. Empty and unavailable states use `EmptyState` (`page` for a whole page, `pane` for the sidebar and Inspector) instead of hand-made blocks. Interface text uses weights 400 and 500 only (Markdown headings, keycaps and the 9px card-hand titles excepted). Surface radii use the five `--radius-*` tokens (small 6 / control 8 / card 10 / panel 14 / large 22) or 999px capsules; Home's narrowed centered entry bar (which stays unfocused on open, uses a quiet inline action when empty, and nests `--radius-small` buttons when active) and Home notice/question cards use `--radius-card`, Home's Recently Added and Writing lists stay frameless over open space with hairline dividers (when there are no writings yet, the Writing header keeps its quiet inline New Writing action and the body shows a single tertiary placeholder line aligned with the first Recently Added row), and buttons inside the Settings window are small rounded rectangles rather than capsules, because a capsule is rounder than the form group around it; floating glass uses `var(--glass-shadow)`. On touch screens (`pointer: coarse`) pills grow to touch size, like the iPad app. Change these together with the native app.

Validate changes proportionally. For small, localized changes, run `npm run typecheck` and only the directly relevant targeted tests; do not run the full test suite or production build every time. Run the complete validation set for broad, high-risk, cross-module, release-oriented changes, or when the user explicitly requests it:

```sh
npm run typecheck
npm test
npm run build
```
