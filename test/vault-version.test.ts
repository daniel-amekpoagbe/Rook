import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

// The shared SQL layer caches its database, so point this file at a private
// SQLite file before importing the persistence module.
const dataDir = mkdtempSync(join(tmpdir(), 'rook-vault-version-'))
process.env.ROOK_DATA_DIR = dataDir
delete process.env.ROOK_DATABASE_URL

const db = await import('../src/server/db.server')

after(() => rmSync(dataDir, { recursive: true, force: true }))

const now = Date.now()

async function createUser(id: string): Promise<void> {
  await db.createUserWithVault(
    {
      id,
      handle: `${id}@example.com`,
      kdf: JSON.stringify({ algorithm: 'argon2id', t: 3, m: 65536, p: 1, salt: 'x'.repeat(24) }),
      auth_hash: 'a'.repeat(64),
      created_at: now,
    },
    {
      user_id: id,
      ciphertext: 'ciphertext-1',
      nonce: 'nonce-1',
      version: 1,
      updated_at: now,
    },
  )
}

test('a stale vault save updates nothing', async () => {
  await createUser('vault-stale')

  const first = await db.updateVaultIfVersion(
    {
      user_id: 'vault-stale',
      ciphertext: 'ciphertext-2',
      nonce: 'nonce-2',
      version: 2,
      updated_at: now + 1,
    },
    1,
  )
  assert.equal(first, true)

  const stale = await db.updateVaultIfVersion(
    {
      user_id: 'vault-stale',
      ciphertext: 'ciphertext-3',
      nonce: 'nonce-3',
      version: 2,
      updated_at: now + 2,
    },
    1,
  )
  assert.equal(stale, false)

  const row = await db.getVault('vault-stale')
  assert.equal(row?.ciphertext, 'ciphertext-2')
  assert.equal(row?.version, 2)
})

test('only one of two concurrent saves wins', async () => {
  await createUser('vault-race')

  const results = await Promise.all(
    ['a', 'b'].map((suffix, index) =>
      db.updateVaultIfVersion(
        {
          user_id: 'vault-race',
          ciphertext: `ciphertext-${suffix}`,
          nonce: `nonce-${suffix}`,
          version: 2,
          updated_at: now + index,
        },
        1,
      ),
    ),
  )

  assert.deepEqual(results.sort(), [false, true])
  const row = await db.getVault('vault-race')
  assert.equal(row?.version, 2)
})

test('rotation refuses to overwrite a newer vault version', async () => {
  await createUser('vault-rotate')

  await db.updateVaultIfVersion(
    {
      user_id: 'vault-rotate',
      ciphertext: 'newer',
      nonce: 'newer-nonce',
      version: 2,
      updated_at: now + 5,
    },
    1,
  )

  await assert.rejects(
    db.rotateUserKeys({
      userId: 'vault-rotate',
      kdf: '{}',
      authHash: 'b'.repeat(64),
      expectedVersion: 1,
      vault: {
        user_id: 'vault-rotate',
        ciphertext: 'rotated',
        nonce: 'rotated-nonce',
        version: 2,
        updated_at: now + 6,
      },
    }),
    /CONFLICT/,
  )

  const row = await db.getVault('vault-rotate')
  assert.equal(row?.ciphertext, 'newer')
  assert.equal(row?.version, 2)
})
