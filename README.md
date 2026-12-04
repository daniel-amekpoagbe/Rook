# Rook

Rook is a zero-knowledge password manager. The master password never leaves the browser. The server stores ciphertext, public keys, and hashes.

The name and mark are a chess rook: a quiet castle for the things that unlock your day.

Rook has not been independently audited. Keep another copy of anything you cannot afford to lose. A forgotten master password can only be reset with the recovery key issued when the vault was created or last re-keyed; without that key the vault cannot be recovered.

## Stack

| Layer | Technology |
| --- | --- |
| Language | TypeScript |
| UI | React 19, TanStack Router, TanStack Start |
| Build | Vite 8, Nitro |
| Styling | Tailwind CSS v4 |
| Type | Inter (interface), JetBrains Mono (secrets and codes) |
| Icons | `react-icons` |
| Validation | Zod |
| Crypto | `@noble/hashes` (Argon2id, HKDF-SHA256, SHA-256), `@noble/ciphers` (XChaCha20-Poly1305), WebCrypto (P-256) |
| Sign-in | Master password in the browser, httpOnly session cookie |
| Local database | SQLite through `node:sqlite` |
| Production database | PostgreSQL through `pg`, hosted on Supabase |
| App hosting | Vercel (Nitro `vercel` preset) |
| Tests | Node.js test runner via `tsx`, Playwright |

Supabase is the PostgreSQL host. Rook does not use Supabase Auth, because the master password must never be sent to the server.

## Features

**Vault**

- Logins, secure notes, cards, and identities
- Create, edit, favorite, tag, search, and sort
- One-level folders for grouping credentials, with counts and folder filtering
- Folder names and assignments are encrypted with the vault; the server never sees them
- The last 20 versions of an item, trash, restore, and permanent delete
- Permanent-delete tombstones, so a stale copy cannot resurrect a deleted item
- Save conflicts: merge both versions, keep this tab, or load the server version
- Password generator and a strength estimate
- Audit for weak, reused, and stale passwords
- Optional Have I Been Pwned check using k-anonymity (a 5-character SHA-1 prefix leaves the browser)

**Sharing**

- Create a read-only link for a login
- The share key stays in the URL fragment; the server stores only ciphertext
- Links expire after three days, and the owner can revoke one from the item or from Shared by me
- Anyone with the link can view and copy the login. It is not copied into their vault
- The public page shows the login read-only, with per-field copy controls and a link to its website

**Account**

- Argon2id (64 MiB, 3 iterations, parallelism 1) and a per-account salt
- Master-password rotation re-wraps the vault, the sharing identity, and the recovery envelope in one atomic update, then signs out every other session; the changing tab receives a fresh cookie
- A zero-knowledge recovery key that resets a forgotten master password without sending the key or the vault key to the server
- Rotating the master password or issuing a new recovery key replaces the previous recovery key
- Idle auto-lock, and copied secrets cleared from the clipboard after 30 seconds
- Encrypted backup export and import
- CSV export, with a plaintext warning
- Import from Chrome CSV, 1Password CSV, Bitwarden JSON or CSV, and Rook CSV, with a preview and duplicate detection

**Interface**

- Three panes on a wide screen: navigation, item list, and detail
- A drawer and a list/detail swap on a narrow screen
- Light and dark themes

## How encryption works

```
browser                                              server
──────                                               ──────

master password
      │
      │ Argon2id(salt, t=3, m=64 MiB, p=1)
      ▼
  masterKey
      │
      ├── HKDF-SHA256("keynest/auth/v1")  ──► authKey ──► SHA-256 ──► auth hash
      │
      └── HKDF-SHA256("keynest/vault/v1") ──► vaultKey
                                                  │
                                           XChaCha20-Poly1305
                                                  │
                                           ciphertext + nonce  ──►  database
```

| Key | Role | Where it lives |
| --- | --- | --- |
| `masterKey` | Root secret | Browser memory. It is never stored. |
| `authKey` | Proves who you are | Hashed again before it is sent. The database stores that hash. |
| `vaultKey` | Encrypts the vault | Browser memory only. |

The two HKDF info strings are domain separators. They are part of key derivation. Changing them produces different keys and makes existing vaults impossible to open.

The server stores `SHA-256(authHash)` and ciphertext. A database copy is not enough to sign in or to decrypt a vault. The KDF parameters and salt are public, and they are bound into the ciphertext as associated data, so a modified header fails to open.

Each account also has a P-256 identity. The public key is stored in the clear so other people can share with that account. The private key is encrypted with the vault key before it is saved.

## Recovery key

The recovery key is a 160-bit secret, shown once as 40 hexadecimal characters in five-character groups. It never leaves the browser.

```
recovery key
      │
      ├── HKDF-SHA256("rook/vault-recovery/auth/v1") ──► recoveryAuthKey
      │                                                       │
      │                                                  SHA-256 (sent, hashed again)
      │
      └── HKDF-SHA256("rook/vault-recovery/wrap/v1") ──► recoveryWrapKey
                                                              │
                                                     XChaCha20-Poly1305
                                                              │
                                                       vaultKey + handle AAD ──► database
```

To reset a forgotten master password, the browser proves the recovery key to the server, receives the encrypted vault and the recovery envelope, unwraps the old vault key locally, and re-encrypts the vault, the sharing identity, and a new recovery envelope under a new master password. An old recovery key stops working as soon as the master password is changed or a new recovery key is issued.

The server stores a hash of the recovery proof and the sealed vault key. It never sees the recovery key or the plaintext vault key. Losing both the master password and the recovery key means the vault cannot be opened.

## What the database holds

```sql
users(id, handle, kdf, auth_hash, created_at)
vaults(user_id, ciphertext, nonce, version, updated_at)
sessions(token_hash, user_id, expires_at, created_at)
login_attempts(bucket, failures, reset_at)
shares(id, user_id, entry_id, ciphertext, nonce, expires_at, created_at)
user_identities(user_id, public_key, ciphertext, nonce, created_at, updated_at)
recipient_shares(id, owner_id, recipient_id, entry_id, ciphertext, nonce,
                 ephemeral_public_key, wrap_nonce, wrapped_key, created_at, expires_at)
vault_recovery(user_id, auth_hash, ciphertext, nonce, created_at, updated_at)
```

`shares` holds the active read-only links. `recipient_shares` is retained for older recipient-bound shares. Session rows store a hash of the cookie, not the cookie itself. The vault recovery proof is stored as a SHA-256 hash. `vault_recovery` holds the vault key sealed under a key derived from the recovery key, bound to the account handle.

The current vault format is version 9. Versions 2 through 8 still open; version 6 TOTP/2FA fields and the version 7 audit-ignore flag are discarded, older vaults gain an empty folder list, and the vault is rewritten on unlock.

## Threat model

Rook is built so that a stolen database, a stolen session cookie, or a tampered ciphertext does not reveal the vault. A master-password change revokes every existing session. Online guessing is slowed by Argon2id and by a limit of 8 failures per handle per 15 minutes. Failed re-authentication from an open session uses a separate per-account budget, so a login lockout cannot block the owner's saves or password change. Unknown handles receive a deterministic fake salt, so the unlock request looks the same.

Rook does not protect a compromised browser, a malicious extension, or a weak master password. A lost master password can only be reset with the recovery key; a lost recovery key cannot be regenerated without signing in, and losing both means the vault cannot be opened. A recipient who already copied a shared password still has it after the share is revoked.

Anyone who obtains both the recovery key and access to the server can unwrap the vault key and reset the master password. Store the recovery key offline and treat it like the vault itself.

The server is the directory of recipient public keys. A server that substitutes a key could receive a share meant for someone else. A database-only attacker still cannot read the share.

The server can see your handle, vault size, save times, share expiry, who shared with whom, and public keys. It does not see folder names, tags, or item contents.

## Develop

Requires Node.js 24.

```bash
npm install
npm run dev        # http://localhost:3000
```

With no `ROOK_DATABASE_URL`, Rook uses SQLite at `data/rook.db`. Override the directory with `ROOK_DATA_DIR`.

```bash
npm test           # crypto, vault, sharing, import
npm run typecheck
npm run test:e2e   # production build plus the Playwright flows
```

End-to-end tests cover registration, unlock, recovery-key resets, import, history and trash, sharing, conflicts, and the product polish checks. See `e2e/README.md` for running one flow against a server that is already up.

## Deploy

The app runs on Vercel. Supabase provides PostgreSQL. The schema is created on the first request. Use the transaction-pooler connection string (port `6543`).

```env
ROOK_DATABASE_URL=postgresql://postgres.<project-ref>:<password>@<region>.pooler.supabase.com:6543/postgres?sslmode=require
ROOK_DATABASE_SSL=true
ROOK_DATABASE_SSL_REJECT_UNAUTHORIZED=true
ROOK_DATABASE_SSL_CA=certs/supabase-root-2021.crt
ROOK_DATABASE_POOL_MAX=3
ROOK_DATABASE_CONNECT_TIMEOUT_MS=15000
```

Keep `ROOK_DATABASE_URL` on the server. Do not expose it as a `VITE_` variable. If the certificate file is missing at runtime, the server uses the copy bundled in `src/server/supabase-ca.ts`.

On Vercel, the first account can be created and further registration then stays closed. Set `ROOK_ALLOW_REGISTRATION=true` only if this server should keep accepting new vaults. Set it to `false` to close registration before that first account.

If creating an account shows **“New vaults are closed on this server”**, the database already has at least one user. Either unlock that existing vault, or set `ROOK_ALLOW_REGISTRATION=true` in the Vercel **Production** environment and redeploy. Vercel environment changes only apply to new deployments; an existing deployment keeps its old environment.

`npm run build` is the Vercel build. Vercel sets `VERCEL=1`, which selects the Nitro `vercel` preset. Local builds use the `node-server` preset so `npm start` can run `.output/server/index.mjs`.

## Project layout

```
src/lib/crypto.ts              Argon2id, HKDF split, auth proof, AEAD
src/lib/vault.ts               Item schema, seal and open, history, trash, merge, search
src/lib/vault-context.tsx      Unlock, save, conflict, re-key, and auto-lock
src/lib/share.ts               Share payload and link keys
src/lib/recipient-share.ts     P-256 identity and recipient envelopes
src/lib/import.ts              Chrome, 1Password, Bitwarden, and Rook parsers
src/lib/generator.ts           Password generator
src/lib/strength.ts            Strength estimate
src/lib/vault-recovery.ts      Zero-knowledge master-password recovery envelope
src/server/api.ts              Register, login, vault sync, sharing, recovery
src/server/schema.ts           SQLite and PostgreSQL schema
src/server/sql.server.ts       Shared SQL API and both drivers
src/server/db.server.ts        Users, vaults, sessions, shares, recovery
src/server/session.server.ts   Cookie sessions
src/components/                Lock screen, vault, editor, audit, settings, sharing
src/routes/                    App shell and the older public share page
certs/                         Supabase pooler root certificate
e2e/                           Playwright flows
```

The vault provider is mounted in the root shell. A refresh keeps the unlocked vault in `sessionStorage` for this tab only. Lock, sign out, auto-lock, and closing the tab remove it. The key is never sent to the server. Saves run immediately and one at a time. Each save is a compare-and-swap on the vault version, so a save that raced another device conflicts instead of overwriting it. A delayed save is a lost save if the tab closes.

## Small teams and clients

Rook has no organizations or shared team vaults. Each person gets their own account, signs in with their own master password, and only they can open their vault — there is no admin access. Each account has its own recovery key, held only by that person.

To run one deployment for yourself and a few clients:

- Set `ROOK_ALLOW_REGISTRATION=true` in the deployed environment and redeploy. Public deploys otherwise close sign-up after the first account. Vercel environment changes apply only to new deployments.
- Give each client their own handle. Tell them plainly that a forgotten master password can only be reset with the recovery key issued to their account; there is no admin override.
- Use sharing for a one-off handoff of a single login. It is read-only and expires after three days. It is not a shared team vault or an ongoing credential store.
- Back up the database and test a restore. Rook creates its schema on first request and ships no migration or restore tooling, so backups are your responsibility.
- The server can see handles, vault size, save times, and who shared with whom. Do not present this as anonymous storage.

If you need shared team vaults, role-based access, or offboarding, Rook does not do that today; use a tool built for teams instead.

## Contributing

Open an issue or a pull request.

1. Fork the repository and create a branch.
2. Keep secrets in the browser. The server may store ciphertext, public keys, salts, and hashes. It must not receive a master password, vault key, share key, or recovery key.
3. Add or update a test for behavior you change. Run `npm run typecheck` and `npm test`. Run `npm run test:e2e` when the change touches a flow the browser suite covers.
4. Match the existing UI: Inter for the interface, JetBrains Mono for secrets, icons from `react-icons`, and one action blue.
5. Describe the behavior in the pull request, including how you tested it.

Useful places to work:

- Verify a recipient’s public key outside the server, so a substituted key is visible
- Email breach monitoring for addresses already stored in the vault
- Health checks, migration visibility, and a written restore drill for a deployed database

Browser extension, autofill, teams, and single sign-on are outside this repository.
