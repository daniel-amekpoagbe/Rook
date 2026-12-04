# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One person: the project owner, a developer who is building this to understand how password managers work and wants to use it as a real daily vault on their own machine. Desktop browser first; the same surface has to survive a narrow window and a phone-sized viewport. Occasionally shares a login with another Rook account; that recipient uses their own vault and identity.

## Product Purpose

A zero-knowledge personal password manager. It stores logins, secure notes, cards, and identities, generates strong passwords, and audits the vault for weak, reused, or old credentials. Success means the owner reaches for it instead of a notes file: unlock fast, find an item in seconds, copy or download, lock, move on.

## Positioning

The master password is stretched with Argon2id in the browser, split with HKDF into an auth key and a vault key, and the server holds only opaque ciphertext, public keys, and a hash of a hash. Recipient-bound sharing uses P-256 ECDH envelopes, so the server never receives a share key or a recipient private key. A zero-knowledge recovery key can reset a forgotten master password without sending the recovery key or the vault key to the server.

## Operating Context

- A browser tab on a personal machine, usually open beside the site being logged into.
- Short, repeated sessions: unlock, search, copy a password, lock.
- Occasional longer sessions for adding items, rotating passwords, running the audit, and sharing a login with another Rook account.
- Node server with SQLite locally and Supabase PostgreSQL in production on Vercel. The vault is decrypted only in the browser. Refreshing the same tab keeps it unlocked; lock, sign out, auto-lock, and closing the tab clear the key.

## Capabilities and Constraints

- Entry types: login, secure note, card, identity. Favorites, one-level folders, tags, search, sorting.
- Item history (last 20 versions) and trash, both encrypted with the vault; restore a version, restore a deleted item, or remove it permanently.
- Permanent-delete tombstones: a deletion survives conflict merges, so a stale tab or stale vault copy cannot silently resurrect the item. Permanent deletion also revokes the item's recipient shares best-effort.
- Save conflicts are explicit: merge items from both versions, keep this tab's version, or load the server version. Local edits stay encrypted and in memory until the choice is made.
- Share a login's title, username, password, and website with a link. No recipient name is required. The browser seals the payload with a random 32-byte key that stays in the URL fragment; the server stores only ciphertext. Anyone with the full link can view and copy the login. They cannot edit it or save it into a vault from the share. Links expire after three days, and the owner can revoke each one from the item or from Shared by me. Limits: 50 active links per owner, 20 per item.
- Account identity: P-256 ECDH. The PKCS8 private key is sealed under the vault key and stored server-side only as ciphertext; the public key is a server-visible directory entry. Master-password rotation re-wraps the private key atomically with the vault and auth verifier, and revokes every other session.
- A share link is read-only. It shows the login, per-field copy controls, and a prominent link to its website. It does not grant edit access to the vault item.
- Client-side Argon2id (64 MiB, t=3, p=1), HKDF-SHA256 key split, XChaCha20-Poly1305 vault encryption with the KDF header bound as AAD.
- Vault data version 9 is current. Older versions 2–8 open and migrate; version 5 attachment metadata, version 6 TOTP/2FA fields, and the version 7 audit-ignore flag are discarded on read, and older vaults gain an empty folder list.
- A 160-bit recovery key resets a forgotten master password. The browser unwraps the vault key locally and re-encrypts the vault, sharing identity, and a new recovery envelope under the new password. Rotating the password or the recovery key replaces the previous key; it is shown once and never sent to the server.
- Session cookie holds a random token; the database stores only its SHA-256. Eight failed logins per fifteen minutes. Re-authentication from an unlocked session has a separate budget, so a login lockout cannot block saves.
- Password generator, entropy estimate, and an audit with optional HIBP range check.
- Local import from Chrome CSV, 1Password CSV, Bitwarden JSON/CSV, and Rook CSV, with a preview and duplicate detection.
- Encrypted backups contain the full vault, including item history and trash. CSV export is plaintext and carries an explicit warning.
- Single vault per account. A forgotten master password can only be reset with the recovery key; losing both means the vault cannot be opened. No real-time multi-device sync; concurrent saves reconcile through explicit conflict choices, and a stale save cannot overwrite a newer one. Handles may be email addresses.
- TanStack Start + React 19 + Vite + Tailwind v4 on the client; Node server functions with `node:sqlite` locally and Supabase PostgreSQL in production, deployed on Vercel.
- Iconography must come from `react-icons` (owner directive). No emoji standing in for icons.

## Brand Commitments

- Name: Rook.
- The mark is a solid chess rook in three rounded pieces: crown, neck, base. A rook is a
  castle and a watchful corvid; the brand should feel quiet, guarded, and precise rather than
  playful or aggressive.
- The name, mark, and vault format are Rook's own.
- The product speaks plainly about security. It never implies a recovery path it does not have: the recovery key is the only way to reset a forgotten master password, and losing both means the vault cannot be opened.

## Evidence on Hand

- Working application at `src/`, with passing unit tests (including the import parsers, history, trash, recipient-share envelopes, and recovery-key crypto) and Playwright end-to-end flows.
- A recovery end-to-end flow registers a vault, saves the issued key, resets the master password, and checks that the old password and old key are rejected.
- The vault end-to-end flow creates a login, checks copy controls and the security audit, reloads, locks, rejects a wrong password, and unlocks the persisted item again.
- A folders end-to-end flow creates client folders, moves an item between them, renames a folder, rejects a duplicate name, and deletes a folder without deleting its items.
- A sharing flow verifies ciphertext-only link storage, the three-day lifetime, guest read-only viewing, copying the link and credentials, revocation, and expiry. Long, password-only, and mobile layouts are covered separately.
- `README.md` documents the architecture, sharing key hierarchy, recovery key, limits, Vercel/Supabase deployment, and threat model.
- No real user data, testimonials, benchmarks, or press. Any demo entries are synthetic.

## Product Principles

1. Vault and share keys never leave the tab. The server is untrusted for confidentiality, but it is the sharing key directory, so an actively malicious server can substitute a recipient public key.
2. Retrieval speed beats feature breadth.
3. Every state explains itself: locked, deriving, saving, conflict, error.
4. Plain language over security theater; no false assurances.
5. Calm, precise surfaces. The vault is a tool, not a performance.

## Accessibility & Inclusion

Keyboard-operable controls with visible focus. Body text meets WCAG AA contrast. Controls carry accessible names. Motion is brief and never required to understand state.

## Open Decisions

- How to operate Supabase backups and restore drills for a deployed vault.
- Whether real-time multi-device sync is in scope later.
- Whether to add out-of-band recipient key verification (fingerprints) or a key-transparency mechanism.
- Browser extension and autofill are explicitly out of scope for now.
