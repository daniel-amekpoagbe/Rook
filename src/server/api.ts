import { createServerFn } from '@tanstack/react-start'
import { getRequestHeaders } from '@tanstack/react-start/server'
import { z } from 'zod'
import type { KdfConfig } from '~/lib/crypto'
import { RECIPIENT_SHARE_TTL_MS } from '~/lib/recipient-share'
import { SHARE_TTL_MS } from '~/lib/share'
import { decoyKdf } from './decoy-kdf'
import { registrationAllowed } from './registration-policy'

const kdfSchema = z.object({
  algorithm: z.literal('argon2id'),
  t: z.number().int().min(1).max(10),
  m: z.number().int().min(8_192).max(262_144),
  p: z.number().int().min(1).max(4),
  salt: z.string().min(16).max(128),
})

const handleSchema = z
  .string()
  .trim()
  .min(3)
  .max(64)
  .regex(/^[a-zA-Z0-9._@-]+$/, 'Use letters, numbers, dots, dashes, underscores or an email address')
  .transform((value) => value.toLowerCase())

const base64ish = z.string().min(16).max(8_000_000)

const vaultPayload = {
  ciphertext: base64ish,
  nonce: z.string().min(16).max(64),
}

const shareIdSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    'Invalid share id',
  )

const authHashSchema = z.string().regex(/^[0-9a-f]{64}$/)
const shareCiphertext = z.string().min(16).max(32_000)
const identityPublicKey = z.string().min(40).max(1_024)
const identityCiphertext = z.string().min(16).max(2_000)
const wrappedShareKey = z.string().min(16).max(256)
const recipientEnvelope = {
  ephemeralPublicKey: identityPublicKey,
  wrapNonce: vaultPayload.nonce,
  wrappedKey: wrappedShareKey,
}
const identityPayload = {
  publicKey: identityPublicKey,
  ciphertext: identityCiphertext,
  nonce: vaultPayload.nonce,
}
const recoveryCiphertext = z.string().min(16).max(512)
const recoveryPayload = {
  authHash: authHashSchema,
  ciphertext: recoveryCiphertext,
  nonce: vaultPayload.nonce,
}
const entryIdSchema = z.string().min(1).max(128)
const MAX_ACTIVE_RECIPIENT_SHARES = 50
const MAX_ACTIVE_RECIPIENT_SHARES_PER_ENTRY = 20

async function store() {
  const db = await import('./db.server')
  const session = await import('./session.server')
  return { db, session }
}

const WINDOW_MS = 15 * 60 * 1000
const DUMMY_AUTH_HASH = '0'.repeat(64)

function hostnameOf(host: string): string {
  const value = host.trim().toLowerCase()
  if (value.startsWith('[')) return value.slice(0, value.indexOf(']') + 1)
  const colon = value.indexOf(':')
  return colon === -1 ? value : value.slice(0, colon)
}

function isLocalHost(host: string): boolean {
  const hostname = hostnameOf(host)
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

/** Shared by every instance on a public host. Local tests are not limited by address. */
function abuseAddress(): string | null {
  const headers = getRequestHeaders()
  const host = headers.get('x-forwarded-host') ?? headers.get('host') ?? ''
  if (!process.env.VERCEL && isLocalHost(host)) return null
  const address =
    headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim() ||
    headers.get('x-real-ip')?.trim() ||
    headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  return address.slice(0, 128)
}

async function consumeLimit(
  db: {
    isRateLimited: (bucket: string, now: number, limit?: number) => Promise<boolean>
    recordFailure: (bucket: string, now: number, windowMs: number) => Promise<void>
  },
  bucket: string,
  now: number,
  windowMs: number,
  limit: number,
): Promise<void> {
  if (await db.isRateLimited(bucket, now, limit)) throw new Error('RATE_LIMITED')
  await db.recordFailure(bucket, now, windowMs)
}

interface VerificationScope {
  /** Rate-limit bucket for this proof. Defaults to the shared login bucket. */
  bucket: string
  limit: number
  /** Namespace for the per-address bucket. */
  addressPrefix: string
}

/**
 * Re-authentication from a live session gets its own bucket. Otherwise an
 * attacker who knows the handle could spend eight fake login attempts and then
 * block the unlocked owner's saves and password change for fifteen minutes.
 */
function reauthScope(userId: string): VerificationScope {
  return { bucket: `reauth:${userId}`, limit: 20, addressPrefix: 'reauth-ip' }
}

async function verifyCredentials(
  handleInput: string,
  authHash: string,
  scope?: VerificationScope,
) {
  const { db, session } = await store()
  const handle = handleInput.trim().toLowerCase()
  const now = Date.now()
  const bucket = scope?.bucket ?? `login:${handle}`
  const limit = scope?.limit ?? 8
  const address = abuseAddress()
  const addressBucket = address ? `${scope?.addressPrefix ?? 'login-ip'}:${address}` : null

  if (await db.isRateLimited(bucket, now, limit)) throw new Error('RATE_LIMITED')
  if (addressBucket && (await db.isRateLimited(addressBucket, now, 40))) {
    throw new Error('RATE_LIMITED')
  }

  const user = await db.findUserByHandle(handle)
  const digest = session.sha256Hex(authHash)
  const matches = session.constantTimeEqual(user?.auth_hash ?? DUMMY_AUTH_HASH, digest)
  if (!user || !matches) {
    await db.recordFailure(bucket, now, WINDOW_MS)
    if (addressBucket) await db.recordFailure(addressBucket, now, WINDOW_MS)
    throw new Error('INVALID_CREDENTIALS')
  }

  await db.clearFailures(bucket)
  // A real login also clears the re-authentication budget. Otherwise a stolen
  // session could keep the owner's saves locked after the owner signs in.
  if (!scope) await db.clearFailures(`reauth:${user.id}`)
  return { db, session, user }
}

export const meFn = createServerFn({ method: 'GET' }).handler(async () => {
  const { session } = await store()
  const user = await session.currentUser()
  return { authenticated: Boolean(user), handle: user?.handle ?? null }
})

/**
 * The identity private key is stored only as ciphertext under the vault key.
 * The public key is a key-directory entry used by senders.
 */
export const getIdentityFn = createServerFn({ method: 'GET' }).handler(async () => {
  const { db, session } = await store()
  const user = await session.requireUser()
  const identity = await db.getIdentity(user.id)
  if (!identity) return null
  return {
    publicKey: identity.public_key,
    ciphertext: identity.ciphertext,
    nonce: identity.nonce,
    createdAt: identity.created_at,
    updatedAt: identity.updated_at,
  }
})

export const createIdentityFn = createServerFn({ method: 'POST' })
  .validator(z.object({ ...identityPayload, authHash: authHashSchema }))
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    // A session cookie alone must not let an attacker install a sharing key
    // that future senders would wrap to. Proving the master password binds the
    // identity directory entry to the vault owner.
    const verified = await verifyCredentials(user.handle, data.authHash, reauthScope(user.id))
    if (verified.user.id !== user.id) throw new Error('INVALID_CREDENTIALS')
    const now = Date.now()
    const created = await db.createIdentity({
      user_id: user.id,
      public_key: data.publicKey,
      ciphertext: data.ciphertext,
      nonce: data.nonce,
      created_at: now,
      updated_at: now,
    })
    const identity = await db.getIdentity(user.id)
    if (!identity) throw new Error('IDENTITY_UNAVAILABLE')
    return {
      created,
      identity: {
        publicKey: identity.public_key,
        ciphertext: identity.ciphertext,
        nonce: identity.nonce,
        createdAt: identity.created_at,
        updatedAt: identity.updated_at,
      },
    }
  })

export const registerFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      handle: handleSchema,
      kdf: kdfSchema,
      authHash: z.string().regex(/^[0-9a-f]{64}$/),
      ...vaultPayload,
      recovery: z.object(recoveryPayload).optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const now = Date.now()
    const address = abuseAddress()
    if (address) await consumeLimit(db, `register-ip:${address}`, now, 60 * 60 * 1000, 8)
    const userCount = await db.countUsers()
    const open = registrationAllowed({
      flag: process.env.ROOK_ALLOW_REGISTRATION,
      publicDeployment: Boolean(process.env.VERCEL),
      userCount,
    })
    if (!open) {
      console.warn('Registration closed', {
        flag: process.env.ROOK_ALLOW_REGISTRATION ?? 'unset',
        userCount,
        publicDeployment: Boolean(process.env.VERCEL),
      })
      throw new Error('REGISTRATION_CLOSED')
    }
    if (await db.findUserByHandle(data.handle)) {
      throw new Error('HANDLE_TAKEN')
    }
    const userId = crypto.randomUUID()
    try {
      await db.createUserWithVault(
        {
          id: userId,
          handle: data.handle,
          kdf: JSON.stringify(data.kdf),
          auth_hash: session.sha256Hex(data.authHash),
          created_at: now,
        },
        {
          user_id: userId,
          ciphertext: data.ciphertext,
          nonce: data.nonce,
          version: 1,
          updated_at: now,
        },
        data.recovery
          ? {
              user_id: userId,
              auth_hash: session.sha256Hex(data.recovery.authHash),
              ciphertext: data.recovery.ciphertext,
              nonce: data.recovery.nonce,
              created_at: now,
              updated_at: now,
            }
          : undefined,
      )
    } catch (error) {
      if (db.isUniqueViolation(error)) throw new Error('HANDLE_TAKEN')
      throw error
    }
    await session.startSession(userId)
    return { handle: data.handle, version: 1 }
  })

export const kdfFn = createServerFn({ method: 'POST' })
  .validator(z.object({ handle: z.string().trim().min(1).max(64) }))
  .handler(async ({ data }) => {
    const { db } = await store()
    const handle = data.handle.trim().toLowerCase()
    const now = Date.now()
    await consumeLimit(db, `kdf:${handle}`, now, WINDOW_MS, 40)
    const address = abuseAddress()
    if (address) await consumeLimit(db, `kdf-ip:${address}`, now, WINDOW_MS, 60)
    const user = await db.findUserByHandle(handle)
    if (!user) return { kdf: decoyKdf(handle, await db.getKdfPepper()) }
    return { kdf: JSON.parse(user.kdf) as KdfConfig }
  })

export const loginFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      handle: z.string().trim().min(1).max(64),
      authHash: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  )
  .handler(async ({ data }) => {
    const { session, user } = await verifyCredentials(data.handle, data.authHash)
    await session.startSession(user.id)
    return { handle: user.handle }
  })

/**
 * Re-authenticate the current session without starting a new one. Used by
 * master-password rotation, where the session already exists.
 */
export const verifyAuthFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      handle: handleSchema,
      authHash: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  )
  .handler(async ({ data }) => {
    const { session } = await store()
    const current = await session.requireUser()
    if (current.handle !== data.handle) throw new Error('INVALID_CREDENTIALS')
    const { user } = await verifyCredentials(data.handle, data.authHash, reauthScope(current.id))
    if (user.id !== current.id) throw new Error('INVALID_CREDENTIALS')
    return { ok: true }
  })

export const logoutFn = createServerFn({ method: 'POST' }).handler(async () => {
  const { session } = await store()
  await session.endSession()
  return { ok: true }
})

export const pullVaultFn = createServerFn({ method: 'GET' }).handler(async () => {
  const { db, session } = await store()
  const user = await session.requireUser()
  const row = await db.getVault(user.id)
  if (!row) return null
  return {
    ciphertext: row.ciphertext,
    nonce: row.nonce,
    version: row.version,
    updatedAt: row.updated_at,
  }
})

export const pushVaultFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      baseVersion: z.number().int().min(0),
      authHash: authHashSchema,
      ...vaultPayload,
    }),
  )
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    const verified = await verifyCredentials(user.handle, data.authHash, reauthScope(user.id))
    if (verified.user.id !== user.id) throw new Error('INVALID_CREDENTIALS')
    const current = await db.getVault(user.id)
    if (!current) throw new Error('VAULT_MISSING')
    if (current.version !== data.baseVersion) {
      throw new Error('CONFLICT')
    }
    const now = Date.now()
    const nextVersion = current.version + 1
    const updated = await db.updateVaultIfVersion(
      {
        user_id: user.id,
        ciphertext: data.ciphertext,
        nonce: data.nonce,
        version: nextVersion,
        updated_at: now,
      },
      current.version,
    )
    // A writer that read the same version raced us. Never report success for a
    // save that was overwritten before it landed.
    if (!updated) throw new Error('CONFLICT')
    return { version: nextVersion, updatedAt: now }
  })

/** Re-key: swap KDF salt, auth verifier, vault blob, and identity envelope in one shot. */
export const rotateFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      currentAuthHash: authHashSchema,
      baseVersion: z.number().int().min(1),
      kdf: kdfSchema,
      authHash: authHashSchema,
      ...vaultPayload,
      identity: z.object(identityPayload).optional(),
      recovery: z.object(recoveryPayload).optional(),
    }),
  )
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    // Re-keying changes the verifier itself, so require proof of the current
    // password in the same request. A stolen session cannot rotate the account
    // out from under its owner.
    const verified = await verifyCredentials(
      user.handle,
      data.currentAuthHash,
      reauthScope(user.id),
    )
    if (verified.user.id !== user.id) throw new Error('INVALID_CREDENTIALS')

    const current = await db.getVault(user.id)
    if (!current) throw new Error('VAULT_MISSING')
    // The client re-encrypted the snapshot it last saw. Do not rotate over a
    // save from another device that landed since then.
    if (current.version !== data.baseVersion) throw new Error('CONFLICT')

    const existingIdentity = await db.getIdentity(user.id)
    if (existingIdentity && !data.identity) throw new Error('IDENTITY_REQUIRED')
    if (data.identity) {
      if (!existingIdentity) throw new Error('IDENTITY_MISSING')
      if (existingIdentity.public_key !== data.identity.publicKey) {
        throw new Error('IDENTITY_CHANGED')
      }
    }

    const existingRecovery = await db.getVaultRecovery(user.id)
    if (existingRecovery && !data.recovery) throw new Error('RECOVERY_REQUIRED')

    const now = Date.now()
    const nextVersion = current.version + 1
    await db.rotateUserKeys({
      userId: user.id,
      kdf: JSON.stringify(data.kdf),
      authHash: session.sha256Hex(data.authHash),
      expectedVersion: current.version,
      vault: {
        user_id: user.id,
        ciphertext: data.ciphertext,
        nonce: data.nonce,
        version: nextVersion,
        updated_at: now,
      },
      identity: data.identity
        ? {
            publicKey: data.identity.publicKey,
            ciphertext: data.identity.ciphertext,
            nonce: data.identity.nonce,
            updatedAt: now,
          }
        : undefined,
      recovery: data.recovery
        ? {
            user_id: user.id,
            auth_hash: session.sha256Hex(data.recovery.authHash),
            ciphertext: data.recovery.ciphertext,
            nonce: data.recovery.nonce,
            created_at: existingRecovery?.created_at ?? now,
            updated_at: now,
          }
        : undefined,
      // A password change must end every other session. A cookie stolen before
      // the change should not survive it for the rest of its 30-day lifetime.
      // The current tab gets a fresh cookie below.
      clearSessions: true,
    })
    await session.startSession(user.id)
    return { version: nextVersion, updatedAt: now }
  })

async function verifyVaultRecoveryCredentials(handleInput: string, recoveryAuthHash: string) {
  const { db, session } = await store()
  const handle = handleInput.trim().toLowerCase()
  const now = Date.now()
  const bucket = `vault-recovery:${handle}`
  const address = abuseAddress()
  const addressBucket = address ? `vault-recovery-ip:${address}` : null

  if (await db.isRateLimited(bucket, now)) throw new Error('RATE_LIMITED')
  if (addressBucket && (await db.isRateLimited(addressBucket, now, 40))) {
    throw new Error('RATE_LIMITED')
  }

  const user = await db.findUserByHandle(handle)
  const recovery = user ? await db.getVaultRecovery(user.id) : undefined
  const digest = session.sha256Hex(recoveryAuthHash)
  const matches = session.constantTimeEqual(recovery?.auth_hash ?? DUMMY_AUTH_HASH, digest)
  if (!user || !recovery || !matches) {
    await db.recordFailure(bucket, now, WINDOW_MS)
    if (addressBucket) await db.recordFailure(addressBucket, now, WINDOW_MS)
    throw new Error('INVALID_VAULT_RECOVERY_KEY')
  }

  await db.clearFailures(bucket)
  return { db, session, user, recovery }
}

export const getVaultRecoveryStatusFn = createServerFn({ method: 'GET' }).handler(async () => {
  const { db, session } = await store()
  const user = await session.requireUser()
  const recovery = await db.getVaultRecovery(user.id)
  return {
    configured: Boolean(recovery),
    updatedAt: recovery?.updated_at ?? null,
  }
})

export const saveVaultRecoveryFn = createServerFn({ method: 'POST' })
  .validator(z.object({ currentAuthHash: authHashSchema, ...recoveryPayload }))
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    const verified = await verifyCredentials(
      user.handle,
      data.currentAuthHash,
      reauthScope(user.id),
    )
    if (verified.user.id !== user.id) throw new Error('INVALID_CREDENTIALS')
    const existing = await db.getVaultRecovery(user.id)
    const now = Date.now()
    await db.upsertVaultRecovery({
      user_id: user.id,
      auth_hash: session.sha256Hex(data.authHash),
      ciphertext: data.ciphertext,
      nonce: data.nonce,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    })
    return { configured: true, updatedAt: now }
  })

/**
 * Step 1 of master-password recovery: prove knowledge of the recovery key and
 * receive the wrapped vault key, encrypted vault, and encrypted sharing
 * identity so the browser can re-wrap everything under the new password.
 */
export const beginVaultRecoveryFn = createServerFn({ method: 'POST' })
  .validator(z.object({ handle: handleSchema, recoveryAuthHash: authHashSchema }))
  .handler(async ({ data }) => {
    const { db, user, recovery } = await verifyVaultRecoveryCredentials(
      data.handle,
      data.recoveryAuthHash,
    )
    const vault = await db.getVault(user.id)
    if (!vault) throw new Error('VAULT_MISSING')
    const identity = await db.getIdentity(user.id)
    return {
      handle: user.handle,
      kdf: JSON.parse(user.kdf) as KdfConfig,
      recovery: {
        ciphertext: recovery.ciphertext,
        nonce: recovery.nonce,
      },
      vault: {
        ciphertext: vault.ciphertext,
        nonce: vault.nonce,
        version: vault.version,
        updatedAt: vault.updated_at,
      },
      identity: identity
        ? {
            publicKey: identity.public_key,
            ciphertext: identity.ciphertext,
            nonce: identity.nonce,
            createdAt: identity.created_at,
            updatedAt: identity.updated_at,
          }
        : null,
    }
  })

/**
 * Step 2 of master-password recovery: atomically replace the master-password
 * verifier, KDF salt, encrypted vault, sharing identity envelope, and recovery
 * key envelope, then issue a fresh session.
 */
export const finishVaultRecoveryFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      handle: handleSchema,
      recoveryAuthHash: authHashSchema,
      baseVersion: z.number().int().min(1),
      kdf: kdfSchema,
      authHash: authHashSchema,
      ...vaultPayload,
      identity: z.object(identityPayload).optional(),
      recovery: z.object(recoveryPayload),
    }),
  )
  .handler(async ({ data }) => {
    const { db, session, user, recovery } = await verifyVaultRecoveryCredentials(
      data.handle,
      data.recoveryAuthHash,
    )

    const current = await db.getVault(user.id)
    if (!current) throw new Error('VAULT_MISSING')
    if (current.version !== data.baseVersion) throw new Error('RECOVERY_CONFLICT')

    const existingIdentity = await db.getIdentity(user.id)
    if (existingIdentity && !data.identity) throw new Error('IDENTITY_REQUIRED')
    if (data.identity) {
      if (!existingIdentity) throw new Error('IDENTITY_MISSING')
      if (existingIdentity.public_key !== data.identity.publicKey) {
        throw new Error('IDENTITY_CHANGED')
      }
    }

    const now = Date.now()
    const nextVersion = current.version + 1
    await db.rotateUserKeys({
      userId: user.id,
      kdf: JSON.stringify(data.kdf),
      authHash: session.sha256Hex(data.authHash),
      expectedVersion: current.version,
      vault: {
        user_id: user.id,
        ciphertext: data.ciphertext,
        nonce: data.nonce,
        version: nextVersion,
        updated_at: now,
      },
      identity: data.identity
        ? {
            publicKey: data.identity.publicKey,
            ciphertext: data.identity.ciphertext,
            nonce: data.identity.nonce,
            updatedAt: now,
          }
        : undefined,
      recovery: {
        user_id: user.id,
        auth_hash: session.sha256Hex(data.recovery.authHash),
        ciphertext: data.recovery.ciphertext,
        nonce: data.recovery.nonce,
        created_at: recovery.created_at,
        updated_at: now,
      },
      clearSessions: true,
    })

    await db.clearFailures(`login:${user.handle}`)
    await db.clearFailures(`reauth:${user.id}`)
    await session.startSession(user.id)

    return {
      handle: user.handle,
      version: nextVersion,
      updatedAt: now,
    }
  })

/**
 * Read a share link. The server returns ciphertext only. The key stays in the
 * URL fragment and never reaches this handler.
 */
export const getShareFn = createServerFn({ method: 'GET' })
  .validator(z.object({ id: shareIdSchema }))
  .handler(async ({ data }) => {
    const { db } = await store()
    const now = Date.now()
    await db.deleteExpiredShares(now)
    const share = await db.getShare(data.id)
    if (!share || share.expires_at <= now) throw new Error('SHARE_UNAVAILABLE')
    return {
      id: share.id,
      ciphertext: share.ciphertext,
      nonce: share.nonce,
      expiresAt: share.expires_at,
      createdAt: share.created_at,
    }
  })

const MAX_ACTIVE_LINKS = 50
const MAX_ACTIVE_LINKS_PER_ENTRY = 20

/**
 * Store a read-only share link. The browser seals the login first, so this
 * handler never receives the password or the link key.
 */
export const createShareFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: shareIdSchema,
      entryId: entryIdSchema,
      ciphertext: shareCiphertext,
      nonce: vaultPayload.nonce,
    }),
  )
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    const now = Date.now()
    await db.deleteExpiredShares(now)
    if (await db.countActiveShares(user.id, now) >= MAX_ACTIVE_LINKS) {
      throw new Error('SHARE_LIMIT')
    }
    if (
      await db.countActiveSharesForEntry(user.id, data.entryId, now) >= MAX_ACTIVE_LINKS_PER_ENTRY
    ) {
      throw new Error('SHARE_ENTRY_LIMIT')
    }
    const expiresAt = now + SHARE_TTL_MS
    await db.createShare({
      id: data.id,
      user_id: user.id,
      entry_id: data.entryId,
      ciphertext: data.ciphertext,
      nonce: data.nonce,
      expires_at: expiresAt,
      created_at: now,
    })
    return { id: data.id, expiresAt, createdAt: now }
  })

export const listEntrySharesFn = createServerFn({ method: 'GET' })
  .validator(z.object({ entryId: entryIdSchema }))
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    const now = Date.now()
    await db.deleteExpiredShares(now)
    return { shares: await db.listSharesForEntry(user.id, data.entryId, now) }
  })

export const listSentSharesFn = createServerFn({ method: 'GET' }).handler(async () => {
  const { db, session } = await store()
  const user = await session.requireUser()
  const now = Date.now()
  await db.deleteExpiredShares(now)
  return { shares: await db.listSharesForUser(user.id, now) }
})

export const revokeShareFn = createServerFn({ method: 'POST' })
  .validator(z.object({ id: shareIdSchema }))
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    if (!await db.deleteShareForOwner(data.id, user.id)) throw new Error('SHARE_NOT_FOUND')
    return { ok: true }
  })

/** Resolve a recipient handle to the public half of their sharing identity. */
export const lookupRecipientFn = createServerFn({ method: 'POST' })
  .validator(z.object({ handle: handleSchema }))
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    const recipient = await db.findUserByHandle(data.handle)
    if (!recipient) throw new Error('RECIPIENT_NOT_FOUND')
    if (recipient.id === user.id) throw new Error('RECIPIENT_SELF')
    const identity = await db.getIdentity(recipient.id)
    if (!identity) throw new Error('RECIPIENT_NOT_READY')
    return { handle: recipient.handle, publicKey: identity.public_key }
  })

/**
 * Store one recipient-bound share. The server receives the payload ciphertext
 * and a P-256 envelope for exactly one account; it never receives the random
 * share key or either private key.
 */
export const createRecipientShareFn = createServerFn({ method: 'POST' })
  .validator(
    z.object({
      id: shareIdSchema,
      entryId: entryIdSchema,
      recipientHandle: handleSchema,
      recipientPublicKey: identityPublicKey,
      ciphertext: shareCiphertext,
      nonce: vaultPayload.nonce,
      ...recipientEnvelope,
    }),
  )
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    const recipient = await db.findUserByHandle(data.recipientHandle)
    if (!recipient) throw new Error('RECIPIENT_NOT_FOUND')
    if (recipient.id === user.id) throw new Error('RECIPIENT_SELF')
    const identity = await db.getIdentity(recipient.id)
    if (!identity) throw new Error('RECIPIENT_NOT_READY')
    if (identity.public_key !== data.recipientPublicKey) {
      throw new Error('RECIPIENT_KEY_CHANGED')
    }

    const now = Date.now()
    await db.deleteExpiredRecipientShares(now)
    if (await db.hasActiveRecipientShare(user.id, recipient.id, data.entryId, now)) {
      throw new Error('SHARE_ALREADY_EXISTS')
    }
    if (await db.countActiveRecipientShares(user.id, now) >= MAX_ACTIVE_RECIPIENT_SHARES) {
      throw new Error('SHARE_LIMIT')
    }
    if (
      await db.countActiveRecipientSharesForEntry(user.id, data.entryId, now) >=
      MAX_ACTIVE_RECIPIENT_SHARES_PER_ENTRY
    ) {
      throw new Error('SHARE_ENTRY_LIMIT')
    }

    const expiresAt = now + RECIPIENT_SHARE_TTL_MS
    try {
      await db.createRecipientShare({
        id: data.id,
        owner_id: user.id,
        recipient_id: recipient.id,
        entry_id: data.entryId,
        ciphertext: data.ciphertext,
        nonce: data.nonce,
        ephemeral_public_key: data.ephemeralPublicKey,
        wrap_nonce: data.wrapNonce,
        wrapped_key: data.wrappedKey,
        created_at: now,
        expires_at: expiresAt,
      })
    } catch (error) {
      if (db.isUniqueViolation(error)) throw new Error('SHARE_ALREADY_EXISTS')
      throw error
    }

    return {
      id: data.id,
      recipientHandle: recipient.handle,
      expiresAt,
      createdAt: now,
    }
  })

export const listSentRecipientSharesFn = createServerFn({ method: 'GET' })
  .validator(z.object({ entryId: entryIdSchema }))
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    const now = Date.now()
    await db.deleteExpiredRecipientShares(now)
    return { shares: await db.listSentRecipientShares(user.id, data.entryId, now) }
  })

export const listAllSentRecipientSharesFn = createServerFn({ method: 'GET' }).handler(
  async () => {
    const { db, session } = await store()
    const user = await session.requireUser()
    const now = Date.now()
    await db.deleteExpiredRecipientShares(now)
    return { shares: await db.listAllSentRecipientShares(user.id, now) }
  },
)

export const listReceivedRecipientSharesFn = createServerFn({ method: 'GET' }).handler(
  async () => {
    const { db, session } = await store()
    const user = await session.requireUser()
    const now = Date.now()
    await db.deleteExpiredRecipientShares(now)
    return { shares: await db.listReceivedRecipientShares(user.id, now) }
  },
)

export const revokeRecipientShareFn = createServerFn({ method: 'POST' })
  .validator(z.object({ id: shareIdSchema }))
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    if (!await db.deleteRecipientShareForOwner(data.id, user.id)) {
      throw new Error('SHARE_NOT_FOUND')
    }
    return { ok: true }
  })

/** A recipient can remove a share from their inbox; this is a self-revoke. */
export const dismissReceivedRecipientShareFn = createServerFn({ method: 'POST' })
  .validator(z.object({ id: shareIdSchema }))
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    if (!await db.deleteRecipientShareForRecipient(data.id, user.id)) {
      throw new Error('SHARE_NOT_FOUND')
    }
    return { ok: true }
  })

/** Permanent item deletion revokes every recipient share for that opaque id. */
export const deleteRecipientSharesForEntryFn = createServerFn({ method: 'POST' })
  .validator(z.object({ entryId: entryIdSchema }))
  .handler(async ({ data }) => {
    const { db, session } = await store()
    const user = await session.requireUser()
    const deleted = await db.deleteRecipientSharesForEntry(user.id, data.entryId)
    const links = await db.deleteSharesForEntry(user.id, data.entryId)
    return { deleted: deleted + links }
  })
