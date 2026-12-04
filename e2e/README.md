# Browser end-to-end tests

These flows run against a real Rook server with a disposable SQLite database.
They cover registration and unlock, folders, master-password recovery, session
revocation on password rotation, import, history/trash, recipient-bound
sharing, mobile sharing, conflict recovery, and the product polish checks
(theme-aware lock screen, list grouping and filters, modal focus/inert
behavior, audit actions, and bulk trash actions).

## Run the whole suite

```bash
npm run test:e2e
```

This builds the production server, starts it on `127.0.0.1:3100`, runs every
flow in order, and removes the temporary data directory.

## Run against an existing server

```bash
E2E_BASE_URL=http://127.0.0.1:3000 \
DB_PATH=data/rook.db \
npm run test:e2e:only
```

`DB_PATH` is used by the sharing flows to inspect `recipient_shares` and
`user_identities` for ciphertext-only storage, the recipient envelope, and
expiry cleanup.

## Vault flow

`vault.e2e.mjs` creates a vault, adds a login, checks copy controls and the
security audit, reloads, locks, rejects a wrong password, unlocks again, and
exercises the password generator and theme toggle.

## Folders flow

`folders.e2e.mjs` creates two client folders, adds an item in one, moves it to
the other, filters by folder, renames a folder, rejects a duplicate name, and
deletes a folder while verifying that its items are unfiled rather than deleted.
It also checks the folder navigation in the narrow layout.

## Recovery flow

`recovery.e2e.mjs` registers a vault, saves the issued recovery key, stores a
login, locks the vault, and resets the master password with the recovery key.
It confirms the item survives, that the recovery key is replaced, that the old
master password no longer unlocks, and that the old recovery key is rejected
after rotation. It also checks that no plaintext recovery key appears in any
request body.

## Login lockout flow

`login-lockout.e2e.mjs` spends the shared login budget from a third browser and
confirms an already-unlocked session can still save through its separate
re-authentication budget. Before the split, an attacker who knew the handle
could block the owner's saves with eight fake login attempts.

## Session revocation flow

`session-revocation.e2e.mjs` opens the same account in two browser contexts,
changes the master password in the first, and confirms the first tab keeps a
fresh session while the second is signed out. It also verifies the old password
is rejected and the new one unlocks.

## Sharing flow

The main sharing flow creates one vault, then a read-only link. The test checks
SQLite directly to confirm the `shares` row is ciphertext only, lasts exactly
three days, and that the password never appears in a request body. A second
browser opens the link, reveals the password, and confirms there is no edit
control. Revoking the link makes it unavailable. A second link is expired in
SQLite and the public page refuses it.

`share-inbox.e2e.mjs` opens Shared by me, finds the read-only link, and revokes
it. `share-edge.e2e.mjs` covers long and password-only items on the public
page, including no horizontal overflow. `share-mobile.e2e.mjs` creates and
opens a link at a 390 px viewport.

## Polish flow

`polish.e2e.mjs` creates an account and checks that the lock screen follows the
light/dark theme, favorites are grouped, tag filtering and sorting work, modals
trap focus and inert the background, audit findings can be ignored/restored and
open the generator, and trash supports multi-select restore and empty-trash.

## Local browser selection

By default the suite uses the Chromium bundled with Playwright. Install it once:

```bash
npx playwright install chromium
```

To use a system Chrome instead:

```bash
PLAYWRIGHT_CHANNEL=chrome npm run test:e2e:only
```

Screenshots and failure captures are written to `e2e/artifacts/` (ignored by
git). CI uploads that directory when a run fails.
