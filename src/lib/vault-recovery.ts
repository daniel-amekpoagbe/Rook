/**
 * Zero-knowledge master-password recovery.
 *
 * A 160-bit recovery key (40 hex characters, formatted in 5-character groups
 * like `aaaaa-bbbbb-...`) is split with HKDF-SHA256 into two independent subkeys:
 *
 *   recoveryAuthKey = HKDF-SHA256(recoveryBytes, "rook/vault-recovery/auth/v1")
 *   recoveryWrapKey = HKDF-SHA256(recoveryBytes, "rook/vault-recovery/wrap/v1")
 *
 * The server receives `SHA-256(recoveryAuthKey)` (and stores its SHA-256 hash)
 * plus the user's `vaultKey` encrypted under `recoveryWrapKey` with
 * XChaCha20-Poly1305 and handle-bound AAD. Neither the recovery key nor the
 * vault key ever reaches the server in plaintext.
 */
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'
import {
  decryptBytes,
  encryptBytes,
  KEY_BYTES,
  toHex,
  type SealedBlob,
} from './crypto'

export const VAULT_RECOVERY_BYTES = 20
export const VAULT_RECOVERY_HEX_LENGTH = VAULT_RECOVERY_BYTES * 2
export const VAULT_RECOVERY_FORMAT_VERSION = 1

/** Recovery keys are compared without case, spaces, or grouping dashes. */
export function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Group a raw recovery-key string into five-character chunks for display. */
export function formatRecoveryCode(raw: string): string {
  const normalized = normalizeRecoveryCode(raw)
  return normalized.match(/.{1,5}/g)?.join('-') ?? ''
}

const RECOVERY_AUTH_INFO = new TextEncoder().encode('rook/vault-recovery/auth/v1')
const RECOVERY_WRAP_INFO = new TextEncoder().encode('rook/vault-recovery/wrap/v1')

export interface SealedVaultRecovery extends SealedBlob {
  authHash: string
}

export function generateVaultRecoveryKey(): string {
  return formatRecoveryCode(toHex(randomBytes(VAULT_RECOVERY_BYTES)))
}

export function parseVaultRecoveryKey(input: string): Uint8Array {
  const normalized = normalizeRecoveryCode(input)
  if (
    normalized.length !== VAULT_RECOVERY_HEX_LENGTH ||
    !/^[0-9a-f]+$/.test(normalized)
  ) {
    throw new Error('INVALID_VAULT_RECOVERY_KEY')
  }
  const out = new Uint8Array(VAULT_RECOVERY_BYTES)
  for (let i = 0; i < VAULT_RECOVERY_BYTES; i += 1) {
    out[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function deriveVaultRecoveryAuthKey(recoveryBytes: Uint8Array): Uint8Array {
  return hkdf(sha256, recoveryBytes, undefined, RECOVERY_AUTH_INFO, KEY_BYTES)
}

export function deriveVaultRecoveryWrapKey(recoveryBytes: Uint8Array): Uint8Array {
  return hkdf(sha256, recoveryBytes, undefined, RECOVERY_WRAP_INFO, KEY_BYTES)
}

export function vaultRecoveryAuthProof(recoveryKey: string | Uint8Array): string {
  const raw =
    typeof recoveryKey === 'string' ? parseVaultRecoveryKey(recoveryKey) : recoveryKey
  const authKey = deriveVaultRecoveryAuthKey(raw)
  try {
    return toHex(sha256(authKey))
  } finally {
    authKey.fill(0)
    if (typeof recoveryKey === 'string') raw.fill(0)
  }
}

export function vaultRecoveryAad(handle: string): string {
  return JSON.stringify({
    format: 'rook.vault-recovery',
    version: VAULT_RECOVERY_FORMAT_VERSION,
    handle: handle.trim().toLowerCase(),
  })
}

export function sealVaultKeyForRecovery(
  vaultKey: Uint8Array,
  recoveryKey: string,
  handle: string,
): SealedVaultRecovery {
  if (vaultKey.length !== KEY_BYTES) throw new Error('INVALID_VAULT_KEY')
  const raw = parseVaultRecoveryKey(recoveryKey)
  const authKey = deriveVaultRecoveryAuthKey(raw)
  const wrapKey = deriveVaultRecoveryWrapKey(raw)
  try {
    const sealed = encryptBytes(wrapKey, vaultKey, vaultRecoveryAad(handle))
    return {
      authHash: toHex(sha256(authKey)),
      ciphertext: sealed.ciphertext,
      nonce: sealed.nonce,
    }
  } finally {
    raw.fill(0)
    authKey.fill(0)
    wrapKey.fill(0)
  }
}

export function openVaultKeyFromRecovery(
  blob: SealedBlob,
  recoveryKey: string,
  handle: string,
): Uint8Array {
  const raw = parseVaultRecoveryKey(recoveryKey)
  const wrapKey = deriveVaultRecoveryWrapKey(raw)
  try {
    const vaultKey = decryptBytes(wrapKey, blob, vaultRecoveryAad(handle))
    if (vaultKey.length !== KEY_BYTES) throw new Error('INVALID_VAULT_RECOVERY_KEY')
    return vaultKey
  } catch {
    throw new Error('INVALID_VAULT_RECOVERY_KEY')
  } finally {
    raw.fill(0)
    wrapKey.fill(0)
  }
}
