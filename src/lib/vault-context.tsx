import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  authProof,
  deriveAuthKey,
  deriveMasterKey,
  deriveVaultKey,
  KEY_BYTES,
  newKdfConfig,
  type KdfConfig,
} from './crypto'
import {
  createIdentity,
  openIdentity,
  sealIdentityPrivateKey,
  type Identity,
} from './recipient-share'
import {
  deleteTrashedEntry,
  emptyVault,
  entryFingerprint,
  isSupportedVaultFormat,
  MAX_ENTRIES,
  MAX_HISTORY_VERSIONS,
  MAX_TOMBSTONES,
  MAX_TRASH_ITEMS,
  mergeFolders,
  mergeVaultData,
  normalizeFolderRefs,
  openVault,
  openVaultWithFallback,
  openVaultWithFallbackForUnlock,
  sealVault,
  touch,
  upsertEntry,
  VAULT_FORMAT_VERSION,
  type EncryptedVault,
  type Entry,
  type Tombstone,
  type VaultData,
} from './vault'
import {
  generateVaultRecoveryKey,
  openVaultKeyFromRecovery,
  sealVaultKeyForRecovery,
  vaultRecoveryAuthProof,
} from './vault-recovery'
import {
  beginVaultRecoveryFn,
  createIdentityFn,
  deleteRecipientSharesForEntryFn,
  finishVaultRecoveryFn,
  getIdentityFn,
  kdfFn,
  loginFn,
  logoutFn,
  meFn,
  pullVaultFn,
  pushVaultFn,
  registerFn,
  rotateFn,
  saveVaultRecoveryFn,
  verifyAuthFn,
} from '~/server/api'

type Status = 'booting' | 'locked' | 'unlocked'
type SyncState = 'idle' | 'saving' | 'saved' | 'conflict' | 'error'

const SAVE_RETRY_BASE_MS = 1_500
const SAVE_RETRY_MAX_MS = 30_000
const SAVE_RETRY_LIMIT = 5

export type ConflictChoice = 'mine' | 'server' | 'merge'

export interface VaultConflict {
  remoteVersion: number
  remoteUpdatedAt: number
  detectedAt: number
  remoteEntries: number
  remoteTrash: number
}

interface ConflictSnapshot {
  remote: VaultData
  remoteVersion: number
  remoteUpdatedAt: number
  detectedAt: number
}

const ERROR_MESSAGES: Record<string, string> = {
  REGISTRATION_CLOSED: 'New vaults are closed on this server.',
  INVALID_CREDENTIALS: 'Wrong master password.',
  RATE_LIMITED: 'Too many attempts. Try again in a few minutes.',
  UNAUTHENTICATED: 'Your session expired. Unlock again.',
  CONFLICT: 'This vault changed in another session. Resolve the conflict before saving.',
  VAULT_MISSING: 'No vault found for this account.',
  INVALID_VAULT_RECOVERY_KEY: 'That recovery key is not valid for this account.',
  RECOVERY_REQUIRED: 'Your recovery key must be updated when changing the master password.',
  RECOVERY_CONFLICT: 'Your vault changed during recovery. Start the reset again.',
  ENTRY_NOT_FOUND: 'That item no longer exists.',
  RECIPIENT_NOT_FOUND: 'No Rook account uses that handle.',
  RECIPIENT_SELF: 'You already own this item.',
  RECIPIENT_NOT_READY:
    'That account is not ready to receive shares yet. Ask them to unlock Rook once, then try again.',
  RECIPIENT_KEY_CHANGED: 'That account’s sharing key changed. Try again.',
  SHARE_ALREADY_EXISTS: 'This item is already shared with that person.',
  SHARE_LIMIT: 'You have reached the limit of 50 active shares. Revoke an older share first.',
  SHARE_ENTRY_LIMIT: 'This item is shared with 20 people. Revoke one before adding another.',
  SHARE_NOT_FOUND: 'That share no longer exists.',
  SHARE_KEY_INVALID: 'The share key was invalid.',
  SHARE_DECRYPT_FAILED:
    'This share could not be decrypted for your account. It may have been created for a different identity.',
  IDENTITY_REQUIRED:
    'Your sharing identity must be unlocked before changing the master password.',
  IDENTITY_MISSING: 'Your sharing identity is missing. Lock and unlock Rook, then try again.',
  IDENTITY_CHANGED: 'Your sharing identity changed in another session. Unlock again and retry.',
  IDENTITY_UNAVAILABLE: 'Your sharing identity is unavailable. Try again in a moment.',
  IDENTITY_MISMATCH: 'Your sharing identity could not be verified.',
  SHARE_CLEANUP_FAILED:
    'The item was deleted, but its active shares could not be revoked. They expire within three days.',
}

export function friendlyError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (ERROR_MESSAGES[message]) return ERROR_MESSAGES[message]

  // Server-side validation errors arrive as a serialized list of issues.
  try {
    const parsed = JSON.parse(message) as unknown
    if (Array.isArray(parsed) && parsed.length > 0) {
      const first = parsed[0] as { message?: string }
      if (first?.message) return first.message
    }
    const single = parsed as { message?: string }
    if (single?.message) return single.message
  } catch {
    // Not JSON: fall through.
  }

  if (message.includes('invalid_format') || message.includes('too_small')) {
    return 'Please check the form and try again.'
  }
  return message
}

function isConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message === 'CONFLICT' || message.includes('CONFLICT')
}

function isRetryableSaveError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    message !== 'UNAUTHENTICATED' &&
    message !== 'VAULT_MISSING' &&
    message !== 'Vault is locked' &&
    !message.includes('Vault is locked')
  )
}

interface Secrets {
  masterKey: Uint8Array
  vaultKey: Uint8Array
}

const TAB_SESSION_KEY = 'rook.tabSession'

interface TabSession {
  handle: string
  masterKey: string
  vaultKey: string
  kdf: KdfConfig
  // Kept until the user acknowledges the new key so a refresh before saving
  // does not silently lose it. It is cleared on lock just like the vault keys.
  pendingRecoveryKey?: string
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function isKdfConfig(value: unknown): value is KdfConfig {
  if (!value || typeof value !== 'object') return false
  const kdf = value as KdfConfig
  return (
    kdf.algorithm === 'argon2id' &&
    typeof kdf.salt === 'string' &&
    kdf.salt.length > 0 &&
    Number.isInteger(kdf.t) &&
    Number.isInteger(kdf.m) &&
    Number.isInteger(kdf.p)
  )
}

function readTabSession(): TabSession | null {
  try {
    const raw = sessionStorage.getItem(TAB_SESSION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<TabSession>
    if (
      typeof parsed.handle !== 'string' ||
      typeof parsed.masterKey !== 'string' ||
      typeof parsed.vaultKey !== 'string' ||
      !isKdfConfig(parsed.kdf)
    ) {
      return null
    }
    return {
      handle: parsed.handle,
      masterKey: parsed.masterKey,
      vaultKey: parsed.vaultKey,
      kdf: parsed.kdf,
      pendingRecoveryKey:
        typeof parsed.pendingRecoveryKey === 'string' ? parsed.pendingRecoveryKey : undefined,
    }
  } catch {
    return null
  }
}

function writeTabSession(
  secrets: Secrets,
  kdf: KdfConfig,
  handle: string,
  pendingRecoveryKey?: string | null,
) {
  try {
    const existing = readTabSession()
    const pending =
      pendingRecoveryKey !== undefined
        ? pendingRecoveryKey
        : existing?.handle === handle
          ? existing.pendingRecoveryKey
          : undefined
    const payload: TabSession = {
      handle,
      masterKey: bytesToBase64(secrets.masterKey),
      vaultKey: bytesToBase64(secrets.vaultKey),
      kdf,
      ...(pending ? { pendingRecoveryKey: pending } : {}),
    }
    sessionStorage.setItem(TAB_SESSION_KEY, JSON.stringify(payload))
  } catch {
    // A blocked or full session store still leaves this page unlocked.
  }
}

/**
 * A newly issued recovery key is kept in the tab session until the user
 * acknowledges it, so a refresh cannot silently lose a key that was shown only
 * once. It is cleared on lock just like the vault keys.
 */

/** Forget a previously issued key after the user confirms they saved it. */
function clearStoredPendingRecoveryKey() {
  try {
    const raw = sessionStorage.getItem(TAB_SESSION_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && 'pendingRecoveryKey' in parsed) {
        delete parsed.pendingRecoveryKey
        sessionStorage.setItem(TAB_SESSION_KEY, JSON.stringify(parsed))
      }
    }
  } catch {
    // The in-memory dismissal still hides the key for this page.
  }
}

function clearTabSession() {
  try {
    sessionStorage.removeItem(TAB_SESSION_KEY)
  } catch {
    // Locking still wipes the in-memory key when storage is unavailable.
  }
}

function currentAuthHash(secrets: Secrets): string {
  const authKey = deriveAuthKey(secrets.masterKey)
  try {
    return authProof(authKey)
  } finally {
    authKey.fill(0)
  }
}

interface SaveWaiter {
  resolve: () => void
  reject: (error: unknown) => void
}

interface VaultContextValue {
  status: Status
  handle: string | null
  data: VaultData | null
  sync: SyncState
  error: string | null
  conflict: VaultConflict | null
  newlyIssuedRecoveryKey: string | null
  dismissNewlyIssuedRecoveryKey: () => void
  resolveConflict: (choice: ConflictChoice) => Promise<void>
  lastSyncedAt: number | null
  autoLockMinutes: number
  setAutoLockMinutes: (minutes: number) => void
  register: (handle: string, password: string) => Promise<string>
  unlock: (handle: string, password: string) => Promise<void>
  recoverMasterPassword: (
    handle: string,
    recoveryKey: string,
    nextPassword: string,
  ) => Promise<string>
  rotateVaultRecoveryKey: (currentPassword: string) => Promise<string>
  lock: () => void
  signOut: () => Promise<void>
  mutate: (change: (data: VaultData) => VaultData) => void
  ensureIdentity: () => Promise<Identity>
  deleteEntryPermanently: (entryId: string) => Promise<void>
  retrySave: () => void
  changeMasterPassword: (current: string, next: string) => Promise<string>
  exportBackup: () => EncryptedVault | null
  exportCsv: () => string | null
  importBackup: (json: string, password: string) => Promise<void>
  importEntries: (entries: Entry[]) => { added: number; skipped: number }
  clearError: () => void
}

const VaultContext = createContext<VaultContextValue | null>(null)

function wipe(secrets: Secrets | null) {
  if (!secrets) return
  secrets.masterKey.fill(0)
  secrets.vaultKey.fill(0)
}

export function VaultProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('booting')
  const [handle, setHandle] = useState<string | null>(null)
  const [data, setData] = useState<VaultData | null>(null)
  const [sync, setSync] = useState<SyncState>('idle')
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<VaultConflict | null>(null)
  const [newlyIssuedRecoveryKey, setNewlyIssuedRecoveryKey] = useState<string | null>(null)
  const newlyIssuedRecoveryKeyRef = useRef<string | null>(null)
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null)
  const [autoLockMinutes, setAutoLockMinutesState] = useState(60)

  useEffect(() => {
    newlyIssuedRecoveryKeyRef.current = newlyIssuedRecoveryKey
  }, [newlyIssuedRecoveryKey])

  const secretsRef = useRef<Secrets | null>(null)
  const dataRef = useRef<VaultData | null>(null)
  const kdfRef = useRef<KdfConfig | null>(null)
  const versionRef = useRef(0)
  const pendingRef = useRef<VaultData | null>(null)
  const conflictRef = useRef<ConflictSnapshot | null>(null)
  const savingRef = useRef(false)
  const saveWaitersRef = useRef<SaveWaiter[]>([])
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handleRef = useRef<string | null>(null)
  const identityRef = useRef<Identity | null>(null)
  const identityLoadRef = useRef<Promise<Identity> | null>(null)
  const identityGenerationRef = useRef(0)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const retryAttemptRef = useRef(0)
  const flushSavesRef = useRef<() => Promise<void>>(async () => {})

  const clearSaveRetry = useCallback(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
  }, [])

  const settleSaveWaiters = useCallback((error?: unknown) => {
    const waiters = saveWaitersRef.current
    saveWaitersRef.current = []
    for (const waiter of waiters) {
      if (error) waiter.reject(error)
      else waiter.resolve()
    }
  }, [])

  /**
   * Load or create the account's P-256 sharing identity. The private key is
   * decrypted into memory only after the vault is unlocked and is dropped on
   * lock. The server sees a public key plus ciphertext under the vault key.
   */
  const loadIdentity = useCallback(
    async (userHandle: string, vaultKey: Uint8Array): Promise<Identity> => {
      const current = identityRef.current
      if (current) return current
      if (identityLoadRef.current) return identityLoadRef.current

      const generation = identityGenerationRef.current
      const promise = (async () => {
        const assertCurrent = () => {
          if (
            generation !== identityGenerationRef.current ||
            secretsRef.current?.vaultKey !== vaultKey
          ) {
            throw new Error('Vault is locked')
          }
        }

        let row = await getIdentityFn()
        assertCurrent()
        if (!row) {
          const secrets = secretsRef.current
          if (!secrets || secrets.vaultKey !== vaultKey) throw new Error('Vault is locked')
          const authKey = deriveAuthKey(secrets.masterKey)
          let authHash: string
          try {
            authHash = authProof(authKey)
          } finally {
            authKey.fill(0)
          }
          const generated = await createIdentity(userHandle, vaultKey)
          assertCurrent()
          const result = await createIdentityFn({
            data: {
              publicKey: generated.publicKey,
              ciphertext: generated.ciphertext,
              nonce: generated.nonce,
              authHash,
            },
          })
          assertCurrent()
          if (result.created) {
            const identity = {
              publicKey: generated.publicKey,
              privateKey: generated.privateKey,
            }
            identityRef.current = identity
            return identity
          }
          row = result.identity
        }

        if (!row) throw new Error('IDENTITY_UNAVAILABLE')
        const identity = await openIdentity(row, vaultKey, userHandle)
        assertCurrent()
        identityRef.current = identity
        return identity
      })()

      identityLoadRef.current = promise
      try {
        return await promise
      } finally {
        if (identityLoadRef.current === promise) identityLoadRef.current = null
      }
    },
    [],
  )

  const ensureIdentity = useCallback(async (): Promise<Identity> => {
    if (identityRef.current) return identityRef.current
    const secrets = secretsRef.current
    const currentHandle = handleRef.current
    if (!secrets || !currentHandle) throw new Error('Vault is locked')
    return loadIdentity(currentHandle, secrets.vaultKey)
  }, [loadIdentity])

  useEffect(() => {
    const stored = localStorage.getItem('rook.autoLockMinutes') ?? localStorage.getItem('keynest.autoLockMinutes')
    if (stored) {
      const minutes = Number(stored)
      if (Number.isFinite(minutes) && minutes >= 1) setAutoLockMinutesState(minutes)
    }
  }, [])

  const setAutoLockMinutes = useCallback((minutes: number) => {
    const clamped = Math.max(1, Math.min(120, Math.round(minutes)))
    setAutoLockMinutesState(clamped)
    localStorage.setItem('rook.autoLockMinutes', String(clamped))
  }, [])

  const finishUnlockRef = useRef<
    ((masterKey: Uint8Array, kdf: KdfConfig, userHandle: string) => Promise<void>) | null
  >(null)

  const lock = useCallback(() => {
    clearTabSession()
    clearSaveRetry()
    retryAttemptRef.current = 0
    settleSaveWaiters(new Error('Vault is locked'))
    pendingRef.current = null
    conflictRef.current = null
    identityGenerationRef.current += 1
    identityRef.current = null
    identityLoadRef.current = null
    wipe(secretsRef.current)
    secretsRef.current = null
    dataRef.current = null
    kdfRef.current = null
    versionRef.current = 0
    setData(null)
    setConflict(null)
    newlyIssuedRecoveryKeyRef.current = null
    setNewlyIssuedRecoveryKey(null)
    setStatus('locked')
    setSync('idle')
  }, [clearSaveRetry, settleSaveWaiters])

  // Idle auto-lock
  useEffect(() => {
    if (status !== 'unlocked') return
    const reset = () => {
      if (idleTimer.current) clearTimeout(idleTimer.current)
      idleTimer.current = setTimeout(lock, autoLockMinutes * 60 * 1000)
    }
    const events: Array<keyof WindowEventMap> = ['mousemove', 'keydown', 'mousedown', 'touchstart', 'wheel']
    events.forEach((event) => window.addEventListener(event, reset, { passive: true }))
    reset()
    return () => {
      events.forEach((event) => window.removeEventListener(event, reset))
      if (idleTimer.current) clearTimeout(idleTimer.current)
    }
  }, [status, autoLockMinutes, lock])

  const pullRemoteVault = useCallback(async (): Promise<ConflictSnapshot> => {
    const secrets = secretsRef.current
    const kdf = kdfRef.current
    if (!secrets || !kdf) throw new Error('Vault is locked')

    const remote = await pullVaultFn()
    if (!remote) throw new Error('VAULT_MISSING')

    return {
      remote: openVaultWithFallback(
        {
          version: VAULT_FORMAT_VERSION,
          kdf,
          ciphertext: remote.ciphertext,
          nonce: remote.nonce,
          updatedAt: new Date(remote.updatedAt).toISOString(),
        },
        secrets.vaultKey,
      ),
      remoteVersion: remote.version,
      remoteUpdatedAt: remote.updatedAt,
      detectedAt: Date.now(),
    }
  }, [])

  const enterConflict = useCallback((snapshot: ConflictSnapshot) => {
    conflictRef.current = snapshot
    setConflict({
      remoteVersion: snapshot.remoteVersion,
      remoteUpdatedAt: snapshot.remoteUpdatedAt,
      detectedAt: snapshot.detectedAt,
      remoteEntries: snapshot.remote.entries.length,
      remoteTrash: snapshot.remote.trash.length,
    })
    setSync('conflict')
    setError(null)
  }, [])

  const scheduleSaveRetry = useCallback(() => {
    if (retryTimerRef.current || conflictRef.current || !pendingRef.current) return
    if (retryAttemptRef.current >= SAVE_RETRY_LIMIT) return
    const delay = Math.min(SAVE_RETRY_BASE_MS * 2 ** retryAttemptRef.current, SAVE_RETRY_MAX_MS)
    retryAttemptRef.current += 1
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null
      void flushSavesRef.current()
    }, delay)
  }, [])

  /**
   * Saves are immediate, not debounced: an edit is already an explicit user action
   * (Save, delete, favorite), and a debounce window is a window for data loss.
   * Writes are serialized so overlapping mutations cannot race on the version.
   */
  const flushSaves = useCallback(async () => {
    if (savingRef.current) return
    if (conflictRef.current) {
      settleSaveWaiters(new Error('CONFLICT'))
      return
    }
    const secrets = secretsRef.current
    const kdf = kdfRef.current
    if (!secrets || !kdf) {
      settleSaveWaiters(new Error('Vault is locked'))
      return
    }

    savingRef.current = true
    try {
      while (pendingRef.current && !conflictRef.current) {
        const next = pendingRef.current
        pendingRef.current = null
        setSync('saving')
        try {
          const sealed = sealVault(next, secrets.vaultKey, kdf)
          const result = await pushVaultFn({
            data: {
              baseVersion: versionRef.current,
              authHash: currentAuthHash(secrets),
              ciphertext: sealed.ciphertext,
              nonce: sealed.nonce,
            },
          })
          versionRef.current = result.version
          retryAttemptRef.current = 0
          clearSaveRetry()
          setLastSyncedAt(result.updatedAt)
          setSync('saved')
        } catch (caught) {
          if (isConflictError(caught)) {
            // Keep the latest local snapshot. A mutation may have landed while
            // the rejected request was in flight, and that snapshot includes it.
            if (!pendingRef.current) pendingRef.current = next
            retryAttemptRef.current = 0
            clearSaveRetry()
            try {
              enterConflict(await pullRemoteVault())
            } catch (pullError) {
              setSync('error')
              setError(friendlyError(pullError))
            }
            settleSaveWaiters(new Error('CONFLICT'))
            return
          }

          // Keep the snapshot: the edit is still in this tab, and the retry
          // loop below will try again with capped exponential backoff.
          if (!pendingRef.current) pendingRef.current = next
          setSync('error')
          setError(friendlyError(caught))
          settleSaveWaiters(caught)
          if (isRetryableSaveError(caught)) scheduleSaveRetry()
          return
        }
      }
      settleSaveWaiters()
    } finally {
      savingRef.current = false
    }
  }, [clearSaveRetry, enterConflict, pullRemoteVault, scheduleSaveRetry, settleSaveWaiters])

  useEffect(() => {
    flushSavesRef.current = flushSaves
  }, [flushSaves])

  const queueSave = useCallback(
    (next: VaultData) => {
      pendingRef.current = next
      if (conflictRef.current) return
      clearSaveRetry()
      void flushSaves()
    },
    [clearSaveRetry, flushSaves],
  )

  const retrySave = useCallback(() => {
    clearSaveRetry()
    retryAttemptRef.current = 0
    setError(null)
    void flushSaves()
  }, [clearSaveRetry, flushSaves])

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!pendingRef.current && !savingRef.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  const mutate = useCallback(
    (change: (current: VaultData) => VaultData) => {
      const current = dataRef.current
      if (!current) return
      const next = change(current)
      dataRef.current = next
      setData(next)
      queueSave(next)
    },
    [queueSave],
  )

  /**
   * Permanent deletion needs the tombstone to reach the server before any
   * recipient shares for the item are revoked.
   */
  const mutateAndWait = useCallback(
    async (change: (current: VaultData) => VaultData) => {
      const current = dataRef.current
      if (!current) throw new Error('Vault is locked')
      if (conflictRef.current) throw new Error('CONFLICT')
      const next = change(current)
      dataRef.current = next
      setData(next)
      pendingRef.current = next
      const saved = new Promise<void>((resolve, reject) => {
        saveWaitersRef.current.push({ resolve, reject })
      })
      void flushSaves()
      await saved
    },
    [flushSaves],
  )

  const resolveConflict = useCallback(
    async (choice: ConflictChoice) => {
      const snapshot = conflictRef.current
      if (!snapshot) return

      if (choice === 'server') {
        dataRef.current = snapshot.remote
        pendingRef.current = null
        conflictRef.current = null
        clearSaveRetry()
        retryAttemptRef.current = 0
        versionRef.current = snapshot.remoteVersion
        setData(snapshot.remote)
        setConflict(null)
        setLastSyncedAt(snapshot.remoteUpdatedAt)
        setSync('saved')
        setError(null)
        return
      }

      const local = pendingRef.current ?? dataRef.current
      if (!local) return

      let next: VaultData
      try {
        next = choice === 'mine' ? local : mergeVaultData(local, snapshot.remote)
      } catch (caught) {
        setSync('conflict')
        setError(friendlyError(caught))
        return
      }

      const secrets = secretsRef.current
      const kdf = kdfRef.current
      if (!secrets || !kdf) return

      savingRef.current = true
      setSync('saving')
      setError(null)
      try {
        const sealed = sealVault(next, secrets.vaultKey, kdf)
        const result = await pushVaultFn({
          data: {
            baseVersion: snapshot.remoteVersion,
            authHash: currentAuthHash(secrets),
            ciphertext: sealed.ciphertext,
            nonce: sealed.nonce,
          },
        })

        dataRef.current = next
        pendingRef.current = null
        conflictRef.current = null
        clearSaveRetry()
        retryAttemptRef.current = 0
        versionRef.current = result.version
        setData(next)
        setConflict(null)
        setLastSyncedAt(result.updatedAt)
        setSync('saved')
      } catch (caught) {
        if (isConflictError(caught)) {
          try {
            enterConflict(await pullRemoteVault())
            setError('The vault changed again while resolving. Review the latest version and try again.')
          } catch (pullError) {
            setSync('error')
            setError(friendlyError(pullError))
          }
          return
        }

        setSync('conflict')
        setError(friendlyError(caught))
      } finally {
        savingRef.current = false
      }
    },
    [clearSaveRetry, enterConflict, pullRemoteVault],
  )

  const deleteEntryPermanently = useCallback(
    async (entryId: string) => {
      const current = dataRef.current
      if (!current) throw new Error('Vault is locked')
      const trashed = current.trash.find((item) => item.id === entryId)
      if (!trashed) return

      await mutateAndWait((latest) => deleteTrashedEntry(latest, entryId))

      try {
        await deleteRecipientSharesForEntryFn({ data: { entryId } })
      } catch {
        // The item is already gone. Surface the residual share window instead
        // of pretending the deletion was fully clean.
        setError(ERROR_MESSAGES.SHARE_CLEANUP_FAILED ?? 'Active shares could not be revoked.')
      }
    },
    [mutateAndWait],
  )

  const finishUnlock = useCallback(
    async (masterKey: Uint8Array, kdf: KdfConfig, userHandle: string) => {
      const vaultKey = deriveVaultKey(masterKey)
      const normalizedHandle = userHandle.trim().toLowerCase()
      const storedSession = readTabSession()
      const pendingRecoveryKey =
        storedSession?.handle === normalizedHandle
          ? (storedSession.pendingRecoveryKey ?? newlyIssuedRecoveryKeyRef.current)
          : newlyIssuedRecoveryKeyRef.current
      try {
        const remote = await pullVaultFn()
        if (!remote) throw new Error('VAULT_MISSING')

        const opened = openVaultWithFallbackForUnlock(
          {
            version: VAULT_FORMAT_VERSION,
            kdf,
            ciphertext: remote.ciphertext,
            nonce: remote.nonce,
            updatedAt: new Date(remote.updatedAt).toISOString(),
          },
          vaultKey,
        )
        const decrypted = opened.data

        identityGenerationRef.current += 1
        identityRef.current = null
        identityLoadRef.current = null
        wipe(secretsRef.current)
        secretsRef.current = { masterKey, vaultKey }
        kdfRef.current = kdf
        dataRef.current = decrypted
        pendingRef.current = null
        conflictRef.current = null
        clearSaveRetry()
        retryAttemptRef.current = 0
        versionRef.current = remote.version
        setData(decrypted)
        setConflict(null)
        handleRef.current = normalizedHandle
        setHandle(normalizedHandle)
        setStatus('unlocked')
        setSync('saved')
        setLastSyncedAt(remote.updatedAt)
        writeTabSession(
          { masterKey, vaultKey },
          kdf,
          normalizedHandle,
          pendingRecoveryKey ?? undefined,
        )
        if (pendingRecoveryKey) {
          newlyIssuedRecoveryKeyRef.current = pendingRecoveryKey
          setNewlyIssuedRecoveryKey(pendingRecoveryKey)
        }
        if (opened.needsRewrite) {
          // Persist migrations (for example, stripping removed TOTP and 2FA
          // fields) instead of leaving the old plaintext in the stored blob.
          pendingRef.current = decrypted
          void flushSaves()
        }
        void loadIdentity(normalizedHandle, vaultKey).catch(() => {
          // Sharing is optional for unlocking. The next share action retries.
        })
      } catch (caught) {
        masterKey.fill(0)
        vaultKey.fill(0)
        throw caught
      }
    },
    [clearSaveRetry, flushSaves, loadIdentity],
  )

  finishUnlockRef.current = finishUnlock

  // A refresh keeps this tab unlocked. The key stays in sessionStorage, never
  // on the server, and lock, sign-out, auto-lock, and closing the tab clear it.
  useEffect(() => {
    let cancelled = false
    const settleLocked = (nextHandle: string | null) => {
      if (cancelled) return
      setHandle((prev) => {
        const next = prev ?? nextHandle
        handleRef.current = next
        return next
      })
      setStatus((prev) => (prev === 'booting' ? 'locked' : prev))
    }

    const resume = async () => {
      const stored = readTabSession()
      let sessionHandle: string | null = null
      try {
        const result = await meFn()
        sessionHandle = result.handle
      } catch {
        sessionHandle = null
      }
      if (cancelled) return

      const normalizedSession = sessionHandle?.trim().toLowerCase() ?? null
      const sameAccount =
        stored !== null && normalizedSession !== null && stored.handle === normalizedSession
      if (!sameAccount) {
        if (stored) clearTabSession()
        settleLocked(sessionHandle)
        return
      }

      let masterKey: Uint8Array
      let vaultKey: Uint8Array
      try {
        masterKey = base64ToBytes(stored.masterKey)
        vaultKey = base64ToBytes(stored.vaultKey)
      } catch {
        clearTabSession()
        settleLocked(sessionHandle)
        return
      }
      if (masterKey.length !== KEY_BYTES || vaultKey.length !== KEY_BYTES) {
        masterKey.fill(0)
        vaultKey.fill(0)
        clearTabSession()
        settleLocked(sessionHandle)
        return
      }
      vaultKey.fill(0)

      try {
        await finishUnlockRef.current?.(masterKey, stored.kdf, stored.handle)
      } catch {
        if (!cancelled) {
          clearTabSession()
          settleLocked(sessionHandle)
        }
      }
    }

    void resume()
    return () => {
      cancelled = true
    }
  }, [])

  const register = useCallback(async (userHandle: string, password: string): Promise<string> => {
    setError(null)
    const normalizedHandle = userHandle.trim().toLowerCase()
    const kdf = newKdfConfig()
    const masterKey = await deriveMasterKey(password, kdf)
    const vaultKey = deriveVaultKey(masterKey)
    const authKey = deriveAuthKey(masterKey)
    const payload = emptyVault()
    const sealed = sealVault(payload, vaultKey, kdf)
    const recoveryKey = generateVaultRecoveryKey()
    const sealedRecovery = sealVaultKeyForRecovery(vaultKey, recoveryKey, normalizedHandle)

    let result: { handle: string; version: number }
    try {
      result = await registerFn({
        data: {
          handle: userHandle,
          kdf,
          authHash: authProof(authKey),
          ciphertext: sealed.ciphertext,
          nonce: sealed.nonce,
          recovery: sealedRecovery,
        },
      })
    } catch (caught) {
      masterKey.fill(0)
      vaultKey.fill(0)
      throw caught
    } finally {
      authKey.fill(0)
    }

    identityGenerationRef.current += 1
    identityRef.current = null
    identityLoadRef.current = null
    secretsRef.current = { masterKey, vaultKey }
    kdfRef.current = kdf
    versionRef.current = result.version
    dataRef.current = payload
    pendingRef.current = null
    conflictRef.current = null
    clearSaveRetry()
    retryAttemptRef.current = 0
    setData(payload)
    setConflict(null)
    handleRef.current = result.handle
    setHandle(result.handle)
    newlyIssuedRecoveryKeyRef.current = recoveryKey
    setNewlyIssuedRecoveryKey(recoveryKey)
    setStatus('unlocked')
    setSync('saved')
    setLastSyncedAt(Date.now())
    writeTabSession({ masterKey, vaultKey }, kdf, result.handle, recoveryKey)
    void loadIdentity(result.handle, vaultKey).catch(() => {
      // The account exists even if identity setup is delayed. Retry on demand.
    })
    return recoveryKey
  }, [clearSaveRetry, loadIdentity])

  const unlock = useCallback(
    async (userHandle: string, password: string) => {
      setError(null)
      const { kdf } = (await kdfFn({ data: { handle: userHandle } })) as { kdf: KdfConfig }
      const masterKey = await deriveMasterKey(password, kdf)

      try {
        const authKey = deriveAuthKey(masterKey)
        const result = await loginFn({
          data: { handle: userHandle, authHash: authProof(authKey) },
        })
        await finishUnlock(masterKey, kdf, result.handle)
      } catch (caught) {
        masterKey.fill(0)
        throw caught
      }
    },
    [finishUnlock],
  )

  const signOut = useCallback(async () => {
    lock()
    await logoutFn()
    handleRef.current = null
    setHandle(null)
  }, [lock])

  const changeMasterPassword = useCallback(async (current: string, next: string): Promise<string> => {
    const secrets = secretsRef.current
    const kdf = kdfRef.current
    if (!secrets || !kdf || !dataRef.current) throw new Error('Vault is locked')

    // Prove we still know the current password before re-keying. The same
    // proof is sent to rotateFn, which verifies it again before changing the
    // verifier so a stolen session cannot rotate the account.
    const checkKey = deriveAuthKey(await deriveMasterKey(current, kdf))
    let currentAuthHash: string
    try {
      currentAuthHash = authProof(checkKey)
    } finally {
      checkKey.fill(0)
    }
    if (!handle) throw new Error('Not signed in')
    await verifyAuthFn({ data: { handle, authHash: currentAuthHash } })

    // The identity private key is sealed under the vault key, so rotation must
    // re-wrap it in the same atomic server update or received shares break.
    const identity = await ensureIdentity()

    // Read the latest snapshot after the awaits so an edit that landed during
    // verification is included in the re-encrypted vault.
    const payload = dataRef.current
    if (!payload) throw new Error('Vault is locked')

    const nextKdf = newKdfConfig()
    const nextMaster = await deriveMasterKey(next, nextKdf)
    const nextAuth = deriveAuthKey(nextMaster)
    const nextVaultKey = deriveVaultKey(nextMaster)
    const nextRecoveryKey = generateVaultRecoveryKey()
    try {
      const sealed = sealVault(payload, nextVaultKey, nextKdf)
      const sealedIdentity = await sealIdentityPrivateKey(identity, nextVaultKey, handle)
      const sealedRecovery = sealVaultKeyForRecovery(nextVaultKey, nextRecoveryKey, handle)
      const result = await rotateFn({
        data: {
          currentAuthHash,
          baseVersion: versionRef.current,
          kdf: nextKdf,
          authHash: authProof(nextAuth),
          ciphertext: sealed.ciphertext,
          nonce: sealed.nonce,
          identity: {
            publicKey: identity.publicKey,
            ciphertext: sealedIdentity.ciphertext,
            nonce: sealedIdentity.nonce,
          },
          recovery: sealedRecovery,
        },
      })

      wipe(secretsRef.current)
      secretsRef.current = { masterKey: nextMaster, vaultKey: nextVaultKey }
      kdfRef.current = nextKdf
      writeTabSession(secretsRef.current, nextKdf, handle, nextRecoveryKey)
      versionRef.current = result.version
      setSync('saved')
      setLastSyncedAt(result.updatedAt)
      newlyIssuedRecoveryKeyRef.current = nextRecoveryKey
      setNewlyIssuedRecoveryKey(nextRecoveryKey)
      return nextRecoveryKey
    } catch (caught) {
      nextMaster.fill(0)
      nextVaultKey.fill(0)
      throw caught
    } finally {
      nextAuth.fill(0)
    }
  }, [ensureIdentity, handle])

  const rotateVaultRecoveryKey = useCallback(async (currentPassword: string): Promise<string> => {
    const secrets = secretsRef.current
    const kdf = kdfRef.current
    const currentHandle = handleRef.current
    if (!secrets || !kdf || !currentHandle) throw new Error('Vault is locked')

    const checkMaster = await deriveMasterKey(currentPassword, kdf)
    const checkAuth = deriveAuthKey(checkMaster)
    let currentAuthHash: string
    try {
      currentAuthHash = authProof(checkAuth)
    } finally {
      checkMaster.fill(0)
      checkAuth.fill(0)
    }

    const recoveryKey = generateVaultRecoveryKey()
    const sealed = sealVaultKeyForRecovery(secrets.vaultKey, recoveryKey, currentHandle)
    await saveVaultRecoveryFn({
      data: {
        currentAuthHash,
        ...sealed,
      },
    })
    newlyIssuedRecoveryKeyRef.current = recoveryKey
    setNewlyIssuedRecoveryKey(recoveryKey)
    return recoveryKey
  }, [])

  const recoverMasterPassword = useCallback(
    async (userHandle: string, recoveryKeyInput: string, nextPassword: string): Promise<string> => {
      setError(null)
      const normalizedHandle = userHandle.trim().toLowerCase()
      const recoveryAuthHash = vaultRecoveryAuthProof(recoveryKeyInput)
      const bundle = await beginVaultRecoveryFn({
        data: {
          handle: normalizedHandle,
          recoveryAuthHash,
        },
      })

      const oldVaultKey = openVaultKeyFromRecovery(
        bundle.recovery,
        recoveryKeyInput,
        bundle.handle,
      )
      let decrypted: VaultData
      let openedIdentity: Identity | null = null
      try {
        decrypted = openVaultWithFallback(
          {
            version: VAULT_FORMAT_VERSION,
            kdf: bundle.kdf,
            ciphertext: bundle.vault.ciphertext,
            nonce: bundle.vault.nonce,
            updatedAt: new Date(bundle.vault.updatedAt).toISOString(),
          },
          oldVaultKey,
        )
        if (bundle.identity) {
          openedIdentity = await openIdentity(bundle.identity, oldVaultKey, bundle.handle)
        }
      } finally {
        oldVaultKey.fill(0)
      }

      const nextKdf = newKdfConfig()
      const nextMaster = await deriveMasterKey(nextPassword, nextKdf)
      const nextAuth = deriveAuthKey(nextMaster)
      const nextVaultKey = deriveVaultKey(nextMaster)
      const nextRecoveryKey = generateVaultRecoveryKey()

      try {
        const sealedVault = sealVault(decrypted, nextVaultKey, nextKdf)
        const sealedIdentity = openedIdentity
          ? await sealIdentityPrivateKey(openedIdentity, nextVaultKey, bundle.handle)
          : undefined
        const sealedRecovery = sealVaultKeyForRecovery(
          nextVaultKey,
          nextRecoveryKey,
          bundle.handle,
        )
        const result = await finishVaultRecoveryFn({
          data: {
            handle: bundle.handle,
            recoveryAuthHash,
            baseVersion: bundle.vault.version,
            kdf: nextKdf,
            authHash: authProof(nextAuth),
            ciphertext: sealedVault.ciphertext,
            nonce: sealedVault.nonce,
            identity:
              openedIdentity && sealedIdentity
                ? {
                    publicKey: openedIdentity.publicKey,
                    ciphertext: sealedIdentity.ciphertext,
                    nonce: sealedIdentity.nonce,
                  }
                : undefined,
            recovery: sealedRecovery,
          },
        })

        newlyIssuedRecoveryKeyRef.current = nextRecoveryKey
        setNewlyIssuedRecoveryKey(nextRecoveryKey)

        identityGenerationRef.current += 1
        identityRef.current = openedIdentity
        identityLoadRef.current = null
        wipe(secretsRef.current)
        secretsRef.current = { masterKey: nextMaster, vaultKey: nextVaultKey }
        kdfRef.current = nextKdf
        dataRef.current = decrypted
        pendingRef.current = null
        conflictRef.current = null
        clearSaveRetry()
        retryAttemptRef.current = 0
        versionRef.current = result.version
        setData(decrypted)
        setConflict(null)
        handleRef.current = result.handle
        setHandle(result.handle)
        setStatus('unlocked')
        setSync('saved')
        setLastSyncedAt(result.updatedAt)
        writeTabSession(
          { masterKey: nextMaster, vaultKey: nextVaultKey },
          nextKdf,
          result.handle,
          nextRecoveryKey,
        )
        if (!openedIdentity) {
          void loadIdentity(result.handle, nextVaultKey).catch(() => {
            // Sharing is optional for unlocking. The next share action retries.
          })
        }
        return nextRecoveryKey
      } catch (caught) {
        nextMaster.fill(0)
        nextVaultKey.fill(0)
        throw caught
      } finally {
        nextAuth.fill(0)
      }
    },
    [clearSaveRetry, loadIdentity],
  )

  const exportBackup = useCallback((): EncryptedVault | null => {
    const secrets = secretsRef.current
    const kdf = kdfRef.current
    const payload = dataRef.current
    if (!secrets || !kdf || !payload) return null
    return sealVault(payload, secrets.vaultKey, kdf)
  }, [])

  const exportCsv = useCallback((): string | null => {
    const payload = dataRef.current
    if (!payload) return null
    const escape = (value: string | undefined) => `"${(value ?? '').replace(/"/g, '""')}"`
    const header = 'type,title,username,password,url,notes,tags'
    const rows = payload.entries.map((entry: Entry) =>
      [
        entry.type,
        entry.title,
        entry.username,
        entry.password,
        entry.url,
        entry.notes,
        entry.tags.join(' '),
      ]
        .map(escape)
        .join(','),
    )
    return [header, ...rows].join('\n')
  }, [])

  const importEntries = useCallback(
    (entries: Entry[]) => {
      const current = dataRef.current
      if (!current) throw new Error('Vault is locked')

      const room = MAX_ENTRIES - current.entries.length
      if (room <= 0) throw new Error('This vault is at the 10,000 item limit.')

      const seen = new Set([...current.entries, ...current.trash].map(entryFingerprint))
      const accepted: Entry[] = []
      let skipped = 0

      for (const entry of entries) {
        const fingerprint = entryFingerprint(entry)
        if (seen.has(fingerprint) || accepted.length >= room) {
          skipped += 1
          continue
        }
        seen.add(fingerprint)
        accepted.push(entry)
      }

      if (accepted.length > 0) {
        const acceptedIds = new Set(accepted.map((entry) => entry.id))
        const next: VaultData = {
          ...current,
          entries: [...current.entries, ...accepted],
          tombstones: current.tombstones.filter((item) => !acceptedIds.has(item.id)),
        }
        dataRef.current = next
        setData(next)
        queueSave(next)
      }

      return { added: accepted.length, skipped }
    },
    [queueSave],
  )

  const importBackup = useCallback(
    async (json: string, password: string) => {
      const parsed = JSON.parse(json) as EncryptedVault
      if (!parsed || !isSupportedVaultFormat(parsed.format) || !parsed.kdf) {
        throw new Error('Not a Rook backup file')
      }
      const masterKey = await deriveMasterKey(password, parsed.kdf)
      const imported = openVault(parsed, deriveVaultKey(masterKey))

      // Merge by id so importing a backup never silently deletes newer local items.
      const local = dataRef.current ?? emptyVault()
      const mergedEntries = new Map(local.entries.map((entry) => [entry.id, entry]))
      const mergedTrash = new Map(local.trash.map((entry) => [entry.id, entry]))

      for (const entry of imported.entries) {
        mergedEntries.set(entry.id, entry)
        mergedTrash.delete(entry.id)
      }
      for (const entry of imported.trash) {
        if (!mergedEntries.has(entry.id)) mergedTrash.set(entry.id, entry)
      }

      const mergedHistory = { ...local.history }
      for (const [id, versions] of Object.entries(imported.history)) {
        const byUpdatedAt = new Map<string, Entry>()
        for (const version of [
          ...(mergedHistory[id] ?? []),
          ...versions,
        ]) {
          byUpdatedAt.set(version.updatedAt, version)
        }
        mergedHistory[id] = [...byUpdatedAt.values()]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, MAX_HISTORY_VERSIONS)
      }

      const trash = [...mergedTrash.values()].slice(0, MAX_TRASH_ITEMS)
      const keptIds = new Set([...mergedEntries.keys(), ...trash.map((entry) => entry.id)])
      for (const id of Object.keys(mergedHistory)) {
        if (!keptIds.has(id)) delete mergedHistory[id]
      }

      // Importing a backup is an explicit restore. Drop tombstones for items
      // the backup supplies, but retain unrelated permanent-delete markers.
      const importedIds = new Set(
        [...imported.entries, ...imported.trash].map((entry) => entry.id),
      )
      const tombstoneById = new Map<string, Tombstone>()
      for (const tombstone of [...local.tombstones, ...imported.tombstones]) {
        const existing = tombstoneById.get(tombstone.id)
        if (!existing || tombstone.deletedAt.localeCompare(existing.deletedAt) > 0) {
          tombstoneById.set(tombstone.id, tombstone)
        }
      }
      for (const id of importedIds) tombstoneById.delete(id)
      for (const id of keptIds) tombstoneById.delete(id)
      const tombstones = [...tombstoneById.values()]
        .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
        .slice(0, MAX_TOMBSTONES)

      const next = normalizeFolderRefs({
        ...local,
        folders: mergeFolders(local.folders, imported.folders),
        entries: [...mergedEntries.values()],
        trash,
        history: mergedHistory,
        tombstones,
      })

      dataRef.current = next
      setData(next)
      queueSave(next)
    },
    [queueSave],
  )

  const value: VaultContextValue = {
    status,
    handle,
    data,
    sync,
    error,
    conflict,
    newlyIssuedRecoveryKey,
    dismissNewlyIssuedRecoveryKey: () => {
      newlyIssuedRecoveryKeyRef.current = null
      clearStoredPendingRecoveryKey()
      setNewlyIssuedRecoveryKey(null)
    },
    resolveConflict,
    lastSyncedAt,
    autoLockMinutes,
    setAutoLockMinutes,
    register,
    unlock,
    recoverMasterPassword,
    rotateVaultRecoveryKey,
    lock,
    signOut,
    mutate,
    ensureIdentity,
    deleteEntryPermanently,
    retrySave,
    changeMasterPassword,
    exportBackup,
    exportCsv,
    importBackup,
    importEntries,
    clearError: () => setError(null),
  }

  return <VaultContext.Provider value={value}>{children}</VaultContext.Provider>
}

export function useVault(): VaultContextValue {
  const context = useContext(VaultContext)
  if (!context) throw new Error('useVault must be used inside VaultProvider')
  return context
}
