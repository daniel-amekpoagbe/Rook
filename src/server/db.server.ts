/**
 * Server-only persistence. SQLite is used for local development and tests;
 * PostgreSQL (including Supabase PostgreSQL) is used when
 * ROOK_DATABASE_URL is set. Nothing here ever sees a master password or
 * plaintext vault.
 */
import { randomBytes } from 'node:crypto'
import { ensureSchema, getSql, isUniqueViolation, type SqlDatabase } from './sql.server'

async function database(): Promise<SqlDatabase> {
  await ensureSchema()
  return getSql()
}

export { isUniqueViolation }

export interface UserRow {
  id: string
  handle: string
  kdf: string
  auth_hash: string
  created_at: number
}

export async function findUserByHandle(handle: string): Promise<UserRow | undefined> {
  const sql = await database()
  return sql.get<UserRow>('SELECT * FROM users WHERE handle = ?', [handle])
}

export async function findUserById(id: string): Promise<UserRow | undefined> {
  const sql = await database()
  return sql.get<UserRow>('SELECT * FROM users WHERE id = ?', [id])
}

export interface VaultRow {
  user_id: string
  ciphertext: string
  nonce: string
  version: number
  updated_at: number
}

export async function getVault(userId: string): Promise<VaultRow | undefined> {
  const sql = await database()
  return sql.get<VaultRow>('SELECT * FROM vaults WHERE user_id = ?', [userId])
}

/**
 * Compare-and-swap the vault row. A stale writer updates zero rows instead of
 * overwriting a newer save, so two devices cannot silently lose an edit.
 */
export async function updateVaultIfVersion(
  row: VaultRow,
  expectedVersion: number,
): Promise<boolean> {
  const sql = await database()
  const result = await sql.run(
    `UPDATE vaults
     SET ciphertext = ?, nonce = ?, version = ?, updated_at = ?
     WHERE user_id = ? AND version = ?`,
    [row.ciphertext, row.nonce, row.version, row.updated_at, row.user_id, expectedVersion],
  )
  return result.changes === 1
}

/** Registration creates the account and its first vault atomically. */
export async function createUserWithVault(
  user: UserRow,
  vault: VaultRow,
  recovery?: VaultRecoveryRow,
): Promise<void> {
  const sql = await database()
  await sql.transaction(async (tx) => {
    await tx.run(
      'INSERT INTO users (id, handle, kdf, auth_hash, created_at) VALUES (?, ?, ?, ?, ?)',
      [user.id, user.handle, user.kdf, user.auth_hash, user.created_at],
    )
    await tx.run(
      `INSERT INTO vaults (user_id, ciphertext, nonce, version, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [vault.user_id, vault.ciphertext, vault.nonce, vault.version, vault.updated_at],
    )
    if (recovery) {
      await tx.run(
        `INSERT INTO vault_recovery (user_id, auth_hash, ciphertext, nonce, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          recovery.user_id,
          recovery.auth_hash,
          recovery.ciphertext,
          recovery.nonce,
          recovery.created_at,
          recovery.updated_at,
        ],
      )
    }
  })
}

export interface IdentityRow {
  user_id: string
  public_key: string
  ciphertext: string
  nonce: string
  created_at: number
  updated_at: number
}

export async function getIdentity(userId: string): Promise<IdentityRow | undefined> {
  const sql = await database()
  return sql.get<IdentityRow>('SELECT * FROM user_identities WHERE user_id = ?', [userId])
}

/** First writer wins, so two tabs cannot create conflicting account identities. */
export async function createIdentity(row: IdentityRow): Promise<boolean> {
  const sql = await database()
  const result = await sql.run(
    `INSERT INTO user_identities
      (user_id, public_key, ciphertext, nonce, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    [
      row.user_id,
      row.public_key,
      row.ciphertext,
      row.nonce,
      row.created_at,
      row.updated_at,
    ],
  )
  return result.changes > 0
}

export interface RotateUserKeysInput {
  userId: string
  kdf: string
  authHash: string
  vault: VaultRow
  /** The vault version the client re-encrypted from. */
  expectedVersion: number
  identity?: {
    publicKey: string
    ciphertext: string
    nonce: string
    updatedAt: number
  }
  recovery?: VaultRecoveryRow
  clearSessions?: boolean
}

/**
 * Master-password rotation must move the vault, auth verifier, and identity
 * private-key envelope together. A partial update would strand either the
 * vault or every received share behind the old key.
 */
export async function rotateUserKeys(input: RotateUserKeysInput): Promise<void> {
  const sql = await database()
  await sql.transaction(async (tx) => {
    await tx.run('UPDATE users SET kdf = ?, auth_hash = ? WHERE id = ?', [
      input.kdf,
      input.authHash,
      input.userId,
    ])
    const vaultUpdate = await tx.run(
      `UPDATE vaults
       SET ciphertext = ?, nonce = ?, version = ?, updated_at = ?
       WHERE user_id = ? AND version = ?`,
      [
        input.vault.ciphertext,
        input.vault.nonce,
        input.vault.version,
        input.vault.updated_at,
        input.vault.user_id,
        input.expectedVersion,
      ],
    )
    if (vaultUpdate.changes !== 1) throw new Error('CONFLICT')

    if (input.identity) {
      const result = await tx.run(
        `UPDATE user_identities
         SET ciphertext = ?, nonce = ?, updated_at = ?
         WHERE user_id = ? AND public_key = ?`,
        [
          input.identity.ciphertext,
          input.identity.nonce,
          input.identity.updatedAt,
          input.userId,
          input.identity.publicKey,
        ],
      )
      if (result.changes !== 1) throw new Error('IDENTITY_CHANGED')
    }

    if (input.recovery) {
      await tx.run(
        `INSERT INTO vault_recovery (user_id, auth_hash, ciphertext, nonce, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           auth_hash = excluded.auth_hash,
           ciphertext = excluded.ciphertext,
           nonce = excluded.nonce,
           updated_at = excluded.updated_at`,
        [
          input.recovery.user_id,
          input.recovery.auth_hash,
          input.recovery.ciphertext,
          input.recovery.nonce,
          input.recovery.created_at,
          input.recovery.updated_at,
        ],
      )
    }

    if (input.clearSessions) {
      await tx.run('DELETE FROM sessions WHERE user_id = ?', [input.userId])
    }
  })
}

export async function createSession(
  tokenHash: string,
  userId: string,
  expiresAt: number,
  now: number,
): Promise<void> {
  const sql = await database()
  await sql.run(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [tokenHash, userId, expiresAt, now],
  )
}

export async function findSession(
  tokenHash: string,
): Promise<{ user_id: string; expires_at: number } | undefined> {
  const sql = await database()
  return sql.get<{ user_id: string; expires_at: number }>(
    'SELECT user_id, expires_at FROM sessions WHERE token_hash = ?',
    [tokenHash],
  )
}

export async function deleteSession(tokenHash: string): Promise<void> {
  const sql = await database()
  await sql.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash])
}

export async function deleteExpiredSessions(now: number): Promise<void> {
  const sql = await database()
  await sql.run('DELETE FROM sessions WHERE expires_at < ?', [now])
}

export async function countUsers(): Promise<number> {
  const sql = await database()
  const row = await sql.get<{ count: number | string }>('SELECT COUNT(*) AS count FROM users')
  return Number(row?.count ?? 0)
}

/**
 * Secret used only to hide whether a username exists. An env value is shared
 * across instances; otherwise one random value is stored in the database.
 */
export async function getKdfPepper(): Promise<string> {
  const configured = process.env.ROOK_KDF_PEPPER?.trim()
  if (configured && configured.length >= 16) return configured

  const sql = await database()
  const existing = await sql.get<{ value: string }>(
    'SELECT value FROM server_secrets WHERE name = ?',
    ['kdf-pepper'],
  )
  if (existing?.value) return existing.value

  const created = randomBytes(32).toString('base64url')
  await sql.run(
    'INSERT INTO server_secrets (name, value) VALUES (?, ?) ON CONFLICT(name) DO NOTHING',
    ['kdf-pepper', created],
  )
  const stored = await sql.get<{ value: string }>(
    'SELECT value FROM server_secrets WHERE name = ?',
    ['kdf-pepper'],
  )
  if (!stored?.value) throw new Error('KDF_PEPPER_UNAVAILABLE')
  return stored.value
}

/** Fixed-window brute-force guard. Returns true when the caller is locked out. */
export async function isRateLimited(
  bucket: string,
  now: number,
  limit = 8,
): Promise<boolean> {
  const sql = await database()
  const row = await sql.get<{ failures: number; reset_at: number }>(
    'SELECT failures, reset_at FROM login_attempts WHERE bucket = ?',
    [bucket],
  )
  if (!row) return false
  if (row.reset_at <= now) return false
  return Number(row.failures) >= limit
}

export async function recordFailure(
  bucket: string,
  now: number,
  windowMs: number,
): Promise<void> {
  const sql = await database()
  await sql.run(
    `INSERT INTO login_attempts (bucket, failures, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(bucket) DO UPDATE SET
       failures = CASE WHEN login_attempts.reset_at <= ? THEN 1 ELSE login_attempts.failures + 1 END,
       reset_at = CASE WHEN login_attempts.reset_at <= ? THEN excluded.reset_at ELSE login_attempts.reset_at END`,
    [bucket, now + windowMs, now, now],
  )
}

export async function clearFailures(bucket: string): Promise<void> {
  const sql = await database()
  await sql.run('DELETE FROM login_attempts WHERE bucket = ?', [bucket])
}

export interface ShareRow {
  id: string
  user_id: string
  entry_id: string
  ciphertext: string
  nonce: string
  expires_at: number
  created_at: number
}

export async function getShare(id: string): Promise<ShareRow | undefined> {
  const sql = await database()
  return sql.get<ShareRow>('SELECT * FROM shares WHERE id = ?', [id])
}

/** Bearer links remain readable until their original expiry. */
export async function deleteExpiredShares(now: number): Promise<void> {
  const sql = await database()
  await sql.run('DELETE FROM shares WHERE expires_at <= ?', [now])
}

export interface SentLinkShareRow {
  id: string
  entryId: string
  expiresAt: number
  createdAt: number
}

export async function createShare(row: ShareRow): Promise<void> {
  const sql = await database()
  await sql.run(
    `INSERT INTO shares (id, user_id, entry_id, ciphertext, nonce, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.user_id, row.entry_id, row.ciphertext, row.nonce, row.expires_at, row.created_at],
  )
}

export async function countActiveShares(userId: string, now: number): Promise<number> {
  const sql = await database()
  const row = await sql.get<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM shares WHERE user_id = ? AND expires_at > ?',
    [userId, now],
  )
  return Number(row?.count ?? 0)
}

export async function countActiveSharesForEntry(
  userId: string,
  entryId: string,
  now: number,
): Promise<number> {
  const sql = await database()
  const row = await sql.get<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM shares
     WHERE user_id = ? AND entry_id = ? AND expires_at > ?`,
    [userId, entryId, now],
  )
  return Number(row?.count ?? 0)
}

export async function listSharesForEntry(
  userId: string,
  entryId: string,
  now: number,
): Promise<SentLinkShareRow[]> {
  const sql = await database()
  return sql.all<SentLinkShareRow>(
    `SELECT id,
            entry_id AS "entryId",
            expires_at AS "expiresAt",
            created_at AS "createdAt"
     FROM shares
     WHERE user_id = ? AND entry_id = ? AND expires_at > ?
     ORDER BY created_at DESC`,
    [userId, entryId, now],
  )
}

export async function listSharesForUser(userId: string, now: number): Promise<SentLinkShareRow[]> {
  const sql = await database()
  return sql.all<SentLinkShareRow>(
    `SELECT id,
            entry_id AS "entryId",
            expires_at AS "expiresAt",
            created_at AS "createdAt"
     FROM shares
     WHERE user_id = ? AND expires_at > ?
     ORDER BY created_at DESC`,
    [userId, now],
  )
}

export async function deleteShareForOwner(id: string, userId: string): Promise<boolean> {
  const sql = await database()
  const result = await sql.run('DELETE FROM shares WHERE id = ? AND user_id = ?', [id, userId])
  return result.changes > 0
}

export async function deleteSharesForEntry(userId: string, entryId: string): Promise<number> {
  const sql = await database()
  const result = await sql.run('DELETE FROM shares WHERE user_id = ? AND entry_id = ?', [
    userId,
    entryId,
  ])
  return result.changes
}

export interface RecipientShareRow {
  id: string
  owner_id: string
  recipient_id: string
  entry_id: string
  ciphertext: string
  nonce: string
  ephemeral_public_key: string
  wrap_nonce: string
  wrapped_key: string
  created_at: number
  expires_at: number
}

export interface SentRecipientShareRow {
  id: string
  entryId: string
  recipientId: string
  recipientHandle: string
  expiresAt: number
  createdAt: number
}

export interface ReceivedRecipientShareRow {
  id: string
  entryId: string
  ownerHandle: string
  ciphertext: string
  nonce: string
  ephemeralPublicKey: string
  wrapNonce: string
  wrappedKey: string
  expiresAt: number
  createdAt: number
}

export async function createRecipientShare(row: RecipientShareRow): Promise<void> {
  const sql = await database()
  await sql.run(
    `INSERT INTO recipient_shares
      (id, owner_id, recipient_id, entry_id, ciphertext, nonce,
       ephemeral_public_key, wrap_nonce, wrapped_key, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.owner_id,
      row.recipient_id,
      row.entry_id,
      row.ciphertext,
      row.nonce,
      row.ephemeral_public_key,
      row.wrap_nonce,
      row.wrapped_key,
      row.created_at,
      row.expires_at,
    ],
  )
}

export async function countActiveRecipientShares(
  ownerId: string,
  now: number,
): Promise<number> {
  const sql = await database()
  const row = await sql.get<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM recipient_shares WHERE owner_id = ? AND expires_at > ?',
    [ownerId, now],
  )
  return Number(row?.count ?? 0)
}

export async function countActiveRecipientSharesForEntry(
  ownerId: string,
  entryId: string,
  now: number,
): Promise<number> {
  const sql = await database()
  const row = await sql.get<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM recipient_shares
     WHERE owner_id = ? AND entry_id = ? AND expires_at > ?`,
    [ownerId, entryId, now],
  )
  return Number(row?.count ?? 0)
}

export async function hasActiveRecipientShare(
  ownerId: string,
  recipientId: string,
  entryId: string,
  now: number,
): Promise<boolean> {
  const sql = await database()
  const row = await sql.get<{ found: number }>(
    `SELECT 1 AS found FROM recipient_shares
     WHERE owner_id = ? AND recipient_id = ? AND entry_id = ? AND expires_at > ?
     LIMIT 1`,
    [ownerId, recipientId, entryId, now],
  )
  return Boolean(row)
}

export async function listSentRecipientShares(
  ownerId: string,
  entryId: string,
  now: number,
): Promise<SentRecipientShareRow[]> {
  const sql = await database()
  return sql.all<SentRecipientShareRow>(
    `SELECT rs.id,
            rs.entry_id AS "entryId",
            rs.recipient_id AS "recipientId",
            recipient.handle AS "recipientHandle",
            rs.expires_at AS "expiresAt",
            rs.created_at AS "createdAt"
     FROM recipient_shares rs
     JOIN users recipient ON recipient.id = rs.recipient_id
     WHERE rs.owner_id = ? AND rs.entry_id = ? AND rs.expires_at > ?
     ORDER BY rs.created_at DESC`,
    [ownerId, entryId, now],
  )
}

export async function listAllSentRecipientShares(
  ownerId: string,
  now: number,
): Promise<SentRecipientShareRow[]> {
  const sql = await database()
  return sql.all<SentRecipientShareRow>(
    `SELECT rs.id,
            rs.entry_id AS "entryId",
            rs.recipient_id AS "recipientId",
            recipient.handle AS "recipientHandle",
            rs.expires_at AS "expiresAt",
            rs.created_at AS "createdAt"
     FROM recipient_shares rs
     JOIN users recipient ON recipient.id = rs.recipient_id
     WHERE rs.owner_id = ? AND rs.expires_at > ?
     ORDER BY rs.created_at DESC`,
    [ownerId, now],
  )
}

export async function listReceivedRecipientShares(
  recipientId: string,
  now: number,
): Promise<ReceivedRecipientShareRow[]> {
  const sql = await database()
  return sql.all<ReceivedRecipientShareRow>(
    `SELECT rs.id,
            rs.entry_id AS "entryId",
            owner.handle AS "ownerHandle",
            rs.ciphertext,
            rs.nonce,
            rs.ephemeral_public_key AS "ephemeralPublicKey",
            rs.wrap_nonce AS "wrapNonce",
            rs.wrapped_key AS "wrappedKey",
            rs.expires_at AS "expiresAt",
            rs.created_at AS "createdAt"
     FROM recipient_shares rs
     JOIN users owner ON owner.id = rs.owner_id
     WHERE rs.recipient_id = ? AND rs.expires_at > ?
     ORDER BY rs.created_at DESC`,
    [recipientId, now],
  )
}

export async function deleteRecipientShareForOwner(
  id: string,
  ownerId: string,
): Promise<boolean> {
  const sql = await database()
  const result = await sql.run('DELETE FROM recipient_shares WHERE id = ? AND owner_id = ?', [
    id,
    ownerId,
  ])
  return result.changes > 0
}

export async function deleteRecipientShareForRecipient(
  id: string,
  recipientId: string,
): Promise<boolean> {
  const sql = await database()
  const result = await sql.run(
    'DELETE FROM recipient_shares WHERE id = ? AND recipient_id = ?',
    [id, recipientId],
  )
  return result.changes > 0
}

export async function deleteRecipientSharesForEntry(
  ownerId: string,
  entryId: string,
): Promise<number> {
  const sql = await database()
  const result = await sql.run(
    'DELETE FROM recipient_shares WHERE owner_id = ? AND entry_id = ?',
    [ownerId, entryId],
  )
  return result.changes
}

export async function deleteExpiredRecipientShares(now: number): Promise<void> {
  const sql = await database()
  await sql.run('DELETE FROM recipient_shares WHERE expires_at <= ?', [now])
}

export interface VaultRecoveryRow {
  user_id: string
  auth_hash: string
  ciphertext: string
  nonce: string
  created_at: number
  updated_at: number
}

export async function getVaultRecovery(userId: string): Promise<VaultRecoveryRow | undefined> {
  const sql = await database()
  return sql.get<VaultRecoveryRow>('SELECT * FROM vault_recovery WHERE user_id = ?', [userId])
}

export async function upsertVaultRecovery(row: VaultRecoveryRow): Promise<void> {
  const sql = await database()
  await sql.run(
    `INSERT INTO vault_recovery (user_id, auth_hash, ciphertext, nonce, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       auth_hash = excluded.auth_hash,
       ciphertext = excluded.ciphertext,
       nonce = excluded.nonce,
       updated_at = excluded.updated_at`,
    [row.user_id, row.auth_hash, row.ciphertext, row.nonce, row.created_at, row.updated_at],
  )
}
