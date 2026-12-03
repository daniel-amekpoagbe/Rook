import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from '@noble/hashes/utils.js'
import {
  deriveVaultRecoveryAuthKey,
  deriveVaultRecoveryWrapKey,
  formatRecoveryCode,
  generateVaultRecoveryKey,
  normalizeRecoveryCode,
  openVaultKeyFromRecovery,
  parseVaultRecoveryKey,
  sealVaultKeyForRecovery,
  VAULT_RECOVERY_HEX_LENGTH,
  vaultRecoveryAad,
  vaultRecoveryAuthProof,
} from '../src/lib/vault-recovery'

const HANDLE = 'alice@example.com'

function vaultKey(): Uint8Array {
  return randomBytes(32)
}

test('a generated recovery key is 160 bits formatted in five-character groups', () => {
  const recoveryKey = generateVaultRecoveryKey()
  assert.match(recoveryKey, /^[0-9a-f]{5}(-[0-9a-f]{5}){7}$/)
  assert.equal(recoveryKey.replaceAll('-', '').length, VAULT_RECOVERY_HEX_LENGTH)
  assert.equal(parseVaultRecoveryKey(recoveryKey).length, 20)
})

test('recovery key parsing accepts uppercase, spaces and missing dashes', () => {
  const recoveryKey = generateVaultRecoveryKey()
  const formatted = recoveryKey.toUpperCase().replaceAll('-', ' ')
  assert.deepEqual(parseVaultRecoveryKey(formatted), parseVaultRecoveryKey(recoveryKey))
})

test('recovery key parsing rejects malformed keys', () => {
  assert.throws(() => parseVaultRecoveryKey(''), /INVALID_VAULT_RECOVERY_KEY/)
  assert.throws(() => parseVaultRecoveryKey('abc'), /INVALID_VAULT_RECOVERY_KEY/)
  assert.throws(() => parseVaultRecoveryKey('z'.repeat(40)), /INVALID_VAULT_RECOVERY_KEY/)
  assert.throws(
    () => parseVaultRecoveryKey('a'.repeat(VAULT_RECOVERY_HEX_LENGTH - 1)),
    /INVALID_VAULT_RECOVERY_KEY/,
  )
})

test('the auth and wrap subkeys are independent and deterministic', () => {
  const raw = parseVaultRecoveryKey(generateVaultRecoveryKey())
  const auth = deriveVaultRecoveryAuthKey(raw)
  const wrap = deriveVaultRecoveryWrapKey(raw)

  assert.equal(auth.length, 32)
  assert.equal(wrap.length, 32)
  assert.notDeepEqual(auth, wrap)
  assert.deepEqual(auth, deriveVaultRecoveryAuthKey(raw))
  assert.deepEqual(wrap, deriveVaultRecoveryWrapKey(raw))

  auth.fill(0)
  wrap.fill(0)
  raw.fill(0)
})

test('the recovered auth proof matches the sealed envelope and is stable', () => {
  const recoveryKey = generateVaultRecoveryKey()
  const sealed = sealVaultKeyForRecovery(vaultKey(), recoveryKey, HANDLE)
  assert.equal(sealed.authHash, vaultRecoveryAuthProof(recoveryKey))
  assert.equal(sealed.authHash, vaultRecoveryAuthProof(recoveryKey.toUpperCase()))

  const other = generateVaultRecoveryKey()
  assert.notEqual(sealed.authHash, vaultRecoveryAuthProof(other))
})

test('a vault key round-trips through the recovery envelope', () => {
  const key = vaultKey()
  const recoveryKey = generateVaultRecoveryKey()
  const sealed = sealVaultKeyForRecovery(key, recoveryKey, HANDLE)

  const opened = openVaultKeyFromRecovery(sealed, recoveryKey, HANDLE)
  assert.deepEqual(opened, key)

  opened.fill(0)
})

test('the wrong recovery key, wrong handle or a tampered blob is rejected', () => {
  const key = vaultKey()
  const recoveryKey = generateVaultRecoveryKey()
  const sealed = sealVaultKeyForRecovery(key, recoveryKey, HANDLE)

  assert.throws(
    () => openVaultKeyFromRecovery(sealed, generateVaultRecoveryKey(), HANDLE),
    /INVALID_VAULT_RECOVERY_KEY/,
  )
  assert.throws(
    () => openVaultKeyFromRecovery(sealed, recoveryKey, 'bob@example.com'),
    /INVALID_VAULT_RECOVERY_KEY/,
  )
  assert.throws(
    () =>
      openVaultKeyFromRecovery(
        { ...sealed, nonce: sealed.nonce.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) },
        recoveryKey,
        HANDLE,
      ),
    /INVALID_VAULT_RECOVERY_KEY/,
  )
})

test('recovery AAD binds the canonical lowercase handle', () => {
  assert.equal(vaultRecoveryAad(' Alice@Example.com '), vaultRecoveryAad(HANDLE))
  assert.notEqual(vaultRecoveryAad(HANDLE), vaultRecoveryAad('bob@example.com'))
})

test('rotating the recovery key re-wraps the same vault key under a new key', () => {
  const key = vaultKey()
  const oldKey = generateVaultRecoveryKey()
  const oldEnvelope = sealVaultKeyForRecovery(key, oldKey, HANDLE)

  const newKey = generateVaultRecoveryKey()
  const newEnvelope = sealVaultKeyForRecovery(key, newKey, HANDLE)

  assert.notEqual(oldKey, newKey)
  assert.notEqual(oldEnvelope.authHash, newEnvelope.authHash)
  assert.deepEqual(openVaultKeyFromRecovery(newEnvelope, newKey, HANDLE), key)
  assert.throws(
    () => openVaultKeyFromRecovery(newEnvelope, oldKey, HANDLE),
    /INVALID_VAULT_RECOVERY_KEY/,
  )
})

test('a recovery envelope does not expose the vault key', () => {
  const key = vaultKey()
  const sealed = sealVaultKeyForRecovery(key, generateVaultRecoveryKey(), HANDLE)
  const ciphertext = Buffer.from(sealed.ciphertext, 'base64')
  assert.equal(ciphertext.includes(Buffer.from(key)), false)
})

test('recovery-key normalization ignores case, spaces, and dashes', () => {
  assert.equal(normalizeRecoveryCode('ABCDE-12345 fghij'), 'abcde12345fghij')
  assert.equal(normalizeRecoveryCode('  aBcDe-12345  '), 'abcde12345')
})

test('recovery-key formatting groups a 40-character key', () => {
  const formatted = formatRecoveryCode('a'.repeat(40))
  assert.equal(formatted, 'aaaaa-aaaaa-aaaaa-aaaaa-aaaaa-aaaaa-aaaaa-aaaaa')
  assert.equal(normalizeRecoveryCode(formatted), 'a'.repeat(40))
})

test('recovery-key formatting is idempotent for grouped input', () => {
  const code = '0123456789abcdef0123456789abcdef01234567'
  assert.equal(formatRecoveryCode(formatRecoveryCode(code)), formatRecoveryCode(code))
})
