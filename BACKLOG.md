# Backlog

One line per idea or bug. Move items up as priorities change; check them off when done.
Work on one item (or a small group of related ones) per session, then commit.

## 🐞 Bugs
- [ ] Verify Apple Pencil on a real iPad (only tested with simulated pen events): pressure, palm rejection, no scrolling while writing
- [ ] Editing the same page on two devices at the same time: last save wins and can drop the other device's edits
- [ ] Lint errors from React-compiler rules (ref updated during render in `DrawingBlock.tsx`, etc.)
- [x] Dual tap selection issue on elements and pages sidebar. Blue selection stuck + keyboard popping (hover styles only for real pointers; taps on drawings no longer select or focus)
- [] Enter / for command should only appear in new page. Not when already there is content

## 🔜 Now (needed for studying)
- [x] Lasso select: move or resize part of a drawing (L; drag inside to move, corners to resize, Delete/Backspace or the Delete button removes)
- [ ] Image/PDF slide import with ink on top (annotate lecture slides)
- [ ] Search inside page content, not just titles

## 📋 Later
- [x] Dark mode (toolbar toggle; follows the OS until toggled; black ink shows white)
- [ ] Drag pages in the sidebar to reorder or nest them
- [ ] Page icons / emoji
- [ ] Export a page as PDF (for printing or sharing)
- [ ] Offline support on iPad (cache pages, sync when back online)
- [ ] Stroke-to-text (handwriting recognition) for search
- [ ] Shape tool: straighten lines and snap circles/boxes
- [ ] Optional ruled/grid paper background per drawing
- [ ] Split the 1.2 MB JS bundle (lazy-load the editor) for faster first load
- [x] Drawing blocks shrink back when ink is erased or cleared, like they grow (eased height change)

## 🎨 Visual / polish
- [ ] Give the app its own visual identity (colors, icon, typography)
- [ ] Toolbar: show the current pen color/size when Type is selected
- [ ] Better empty state for a new page

## 🚀 Launch (sharing with friends → product)
- [ ] Pick a final product name + trademark check
- [ ] Move storage from JSON files to a database (SQLite/Postgres)
- [ ] Host online (Fly.io / Railway / VPS) with HTTPS + backups
- [ ] Resolve the `@blocknote/xl-multi-column` GPL license (buy, open-source, or replace columns)
- [ ] Terms of Service + Privacy Policy

## 💭 Maybe someday
- [ ] Share a page with a friend (read-only link, then real-time collaboration)
- [ ] Native iPad app (wrap the web app, e.g. Capacitor) for App Store distribution
- [ ] Flashcards generated from notes for exam revision

## Decisions
- Decided: one repo, split into `server/` (backend) and `web/` (frontend) that only talk over the HTTP API; separate repos only if a team or a public API needs it
- Decided: the Android Collector app's chats all land on the one Collector page, tagged by chat name
- Decided: the Collector sorter moves each capture into a category sub-page of Collector, automatically on capture; Claude reuses existing categories (= Collector's child pages) and invents new ones only when none fit
- Decided: the sorter uses Claude Haiku 5.5 (cheapest) and reads links itself (small excerpt) rather than letting Claude browse
- Decided: each account has its own notebook (`data/users/<id>/`); the first account to sign up adopts the existing notebook
- Decided: sign-up is invite-only via `ALLOWED_EMAILS` (`*` opens it to anyone); existing accounts can always log in
