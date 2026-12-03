import { z } from 'zod'
import { decrypt, encrypt, type KdfConfig, type SealedBlob } from './crypto'

export const VAULT_FORMAT = 'rook.vault'
/** Pre-rename backups remain readable; new saves use `rook.vault`. */
export const LEGACY_VAULT_FORMAT = 'keynest.vault'
export const VAULT_FORMAT_VERSION = 1
export const VAULT_DATA_VERSION = 8
export const MAX_ENTRIES = 10000
export const MAX_HISTORY_VERSIONS = 20
export const MAX_TRASH_ITEMS = 1000
export const MAX_TOMBSTONES = 5000

export type VaultFormat = typeof VAULT_FORMAT | typeof LEGACY_VAULT_FORMAT

export function isSupportedVaultFormat(format: string): format is VaultFormat {
  return format === VAULT_FORMAT || format === LEGACY_VAULT_FORMAT
}

export type EntryType = 'login' | 'note' | 'card' | 'identity'

export const entrySchema = z.object({
  id: z.string().min(1),
  type: z.enum(['login', 'note', 'card', 'identity']),
  title: z.string().min(1).max(200),
  username: z.string().max(300).optional(),
  password: z.string().max(2000).optional(),
  url: z.string().max(2000).optional(),
  notes: z.string().max(20000).optional(),
  card: z
    .object({
      number: z.string().max(40).optional(),
      holder: z.string().max(200).optional(),
      expiry: z.string().max(20).optional(),
      cvv: z.string().max(10).optional(),
      pin: z.string().max(20).optional(),
    })
    .optional(),
  identity: z
    .object({
      fullName: z.string().max(200).optional(),
      email: z.string().max(300).optional(),
      phone: z.string().max(50).optional(),
      address: z.string().max(1000).optional(),
    })
    .optional(),
  tags: z.array(z.string().max(50)).max(30).default([]),
  favorite: z.boolean().default(false),
  /**
   * When the password last changed. Kept separate from updatedAt so editing a
   * note does not make an old password look fresh in the security audit.
   */
  passwordUpdatedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Set only while an item is in the trash. */
  deletedAt: z.string().optional(),
})

export type Entry = z.infer<typeof entrySchema>

export const tombstoneSchema = z.object({
  id: z.string().min(1),
  deletedAt: z.string(),
})

export type Tombstone = z.infer<typeof tombstoneSchema>

/** Version 2 is the pre-history schema; it is migrated on read. */
export const legacyVaultDataSchema = z.object({
  version: z.literal(2),
  entries: z.array(entrySchema).max(MAX_ENTRIES),
})

/** Version 3 added history and trash but had no permanent-delete tombstones. */
export const historyVaultDataSchema = z.object({
  version: z.literal(3),
  entries: z.array(entrySchema).max(MAX_ENTRIES),
  trash: z.array(entrySchema).max(MAX_TRASH_ITEMS).default([]),
  history: z.record(z.string(), z.array(entrySchema).max(MAX_HISTORY_VERSIONS)).default({}),
})

/** Version 4 is an older vault schema. Unknown fields are discarded. */
export const v4VaultDataSchema = z.object({
  version: z.literal(4),
  entries: z.array(entrySchema).max(MAX_ENTRIES),
  trash: z.array(entrySchema).max(MAX_TRASH_ITEMS).default([]),
  history: z.record(z.string(), z.array(entrySchema).max(MAX_HISTORY_VERSIONS)).default({}),
  tombstones: z.array(tombstoneSchema).max(MAX_TOMBSTONES).default([]),
})

/**
 * Version 6 stored TOTP secrets and a user-declared 2FA state. Both features
 * are gone, so the fields are discarded and the vault is rewritten as version 8.
 */
const v6EntrySchema = entrySchema.extend({
  totp: z.string().max(200).optional(),
  twoFactor: z.enum(['on', 'off', 'unavailable']).optional(),
})

/**
 * Version 7 added a per-item audit-ignore flag. The flag is gone, so it is
 * discarded and the vault is rewritten as version 8.
 */
const v7EntrySchema = entrySchema.extend({
  auditIgnored: z.boolean().optional(),
})

export const v7VaultDataSchema = z.object({
  version: z.literal(7),
  entries: z.array(v7EntrySchema).max(MAX_ENTRIES),
  trash: z.array(v7EntrySchema).max(MAX_TRASH_ITEMS).default([]),
  history: z.record(z.string(), z.array(v7EntrySchema).max(MAX_HISTORY_VERSIONS)).default({}),
  tombstones: z.array(tombstoneSchema).max(MAX_TOMBSTONES).default([]),
})

export const v6VaultDataSchema = z.object({
  version: z.literal(6),
  entries: z.array(v6EntrySchema).max(MAX_ENTRIES),
  trash: z.array(v6EntrySchema).max(MAX_TRASH_ITEMS).default([]),
  history: z.record(z.string(), z.array(v6EntrySchema).max(MAX_HISTORY_VERSIONS)).default({}),
  tombstones: z.array(tombstoneSchema).max(MAX_TOMBSTONES).default([]),
})

/**
 * Version 5 added encrypted attachment metadata. The attachment feature is
 * gone, so the metadata is discarded and the vault is rewritten as version 8.
 */
export const v5VaultDataSchema = z.object({
  version: z.literal(5),
  entries: z.array(entrySchema).max(MAX_ENTRIES),
  trash: z.array(entrySchema).max(MAX_TRASH_ITEMS).default([]),
  history: z.record(z.string(), z.array(entrySchema).max(MAX_HISTORY_VERSIONS)).default({}),
  tombstones: z.array(tombstoneSchema).max(MAX_TOMBSTONES).default([]),
})

export const vaultDataSchema = z.object({
  version: z.literal(VAULT_DATA_VERSION),
  entries: z.array(entrySchema).max(MAX_ENTRIES),
  trash: z.array(entrySchema).max(MAX_TRASH_ITEMS).default([]),
  history: z.record(z.string(), z.array(entrySchema).max(MAX_HISTORY_VERSIONS)).default({}),
  tombstones: z.array(tombstoneSchema).max(MAX_TOMBSTONES).default([]),
})

export type VaultData = z.infer<typeof vaultDataSchema>
export type VaultHistory = VaultData['history']

export interface EncryptedVault extends SealedBlob {
  format: VaultFormat
  version: typeof VAULT_FORMAT_VERSION
  kdf: KdfConfig
  updatedAt: string
}

/**
 * The header is bound into the AEAD as associated data, so an attacker cannot
 * downgrade the KDF parameters or swap the salt without breaking decryption.
 */
export function headerAad(kdf: KdfConfig, format: VaultFormat = VAULT_FORMAT): string {
  return JSON.stringify({
    format,
    version: VAULT_FORMAT_VERSION,
    kdf: {
      algorithm: kdf.algorithm,
      t: kdf.t,
      m: kdf.m,
      p: kdf.p,
      salt: kdf.salt,
    },
  })
}

export function emptyVault(): VaultData {
  return { version: VAULT_DATA_VERSION, entries: [], trash: [], history: {}, tombstones: [] }
}

/**
 * Older vaults are migrated on read: v2 gains history and trash, v3/v4 gain
 * permanent-delete tombstones, v5 drops legacy attachment metadata, v6 drops
 * TOTP secrets and the declared 2FA state, and v7 drops the audit-ignore flag.
 * The next save writes the current version.
 */
export function parseVaultData(value: unknown): VaultData {
  const current = vaultDataSchema.safeParse(value)
  if (current.success) return current.data

  const v7 = v7VaultDataSchema.safeParse(value)
  if (v7.success) {
    const strip = (entry: z.infer<typeof v7EntrySchema>): Entry => entrySchema.parse(entry)
    return {
      version: VAULT_DATA_VERSION,
      entries: v7.data.entries.map(strip),
      trash: v7.data.trash.map(strip),
      history: Object.fromEntries(
        Object.entries(v7.data.history).map(([id, versions]) => [id, versions.map(strip)]),
      ),
      tombstones: v7.data.tombstones,
    }
  }

  const v6 = v6VaultDataSchema.safeParse(value)
  if (v6.success) {
    const strip = (entry: z.infer<typeof v6EntrySchema>): Entry => entrySchema.parse(entry)
    return {
      version: VAULT_DATA_VERSION,
      entries: v6.data.entries.map(strip),
      trash: v6.data.trash.map(strip),
      history: Object.fromEntries(
        Object.entries(v6.data.history).map(([id, versions]) => [id, versions.map(strip)]),
      ),
      tombstones: v6.data.tombstones,
    }
  }

  const v5 = v5VaultDataSchema.safeParse(value)
  if (v5.success) {
    return {
      version: VAULT_DATA_VERSION,
      entries: v5.data.entries,
      trash: v5.data.trash,
      history: v5.data.history,
      tombstones: v5.data.tombstones,
    }
  }

  const v4 = v4VaultDataSchema.safeParse(value)
  if (v4.success) {
    return {
      version: VAULT_DATA_VERSION,
      entries: v4.data.entries,
      trash: v4.data.trash,
      history: v4.data.history,
      tombstones: v4.data.tombstones,
    }
  }

  const history = historyVaultDataSchema.safeParse(value)
  if (history.success) {
    return {
      version: VAULT_DATA_VERSION,
      entries: history.data.entries,
      trash: history.data.trash,
      history: history.data.history,
      tombstones: [],
    }
  }

  const legacy = legacyVaultDataSchema.safeParse(value)
  if (legacy.success) {
    return {
      version: VAULT_DATA_VERSION,
      entries: legacy.data.entries,
      trash: [],
      history: {},
      tombstones: [],
    }
  }

  // Re-run the current schema so the caller gets the useful validation error.
  return vaultDataSchema.parse(value)
}

export function sealVault(data: VaultData, vaultKey: Uint8Array, kdf: KdfConfig): EncryptedVault {
  const plaintext = JSON.stringify(data)
  const sealed = encrypt(vaultKey, plaintext, headerAad(kdf, VAULT_FORMAT))
  return {
    format: VAULT_FORMAT,
    version: VAULT_FORMAT_VERSION,
    kdf,
    updatedAt: new Date().toISOString(),
    ...sealed,
  }
}

export interface OpenedVault {
  data: VaultData
  /** True when the stored plaintext predates the current data version. */
  needsRewrite: boolean
}

/** Throws if the key is wrong or the blob/header was tampered with. */
export function openVaultForUnlock(
  blob: EncryptedVault,
  vaultKey: Uint8Array,
): OpenedVault {
  if (!isSupportedVaultFormat(blob.format) || blob.version !== VAULT_FORMAT_VERSION) {
    throw new Error('Unsupported vault format')
  }
  const plaintext = decrypt(vaultKey, blob, headerAad(blob.kdf, blob.format))
  const raw: unknown = JSON.parse(plaintext)
  const storedVersion =
    raw && typeof raw === 'object' ? (raw as { version?: unknown }).version : undefined
  return {
    data: parseVaultData(raw),
    needsRewrite: storedVersion !== VAULT_DATA_VERSION,
  }
}

export function openVault(blob: EncryptedVault, vaultKey: Uint8Array): VaultData {
  return openVaultForUnlock(blob, vaultKey).data
}

/**
 * The server stores ciphertext, not the local format label, so a pre-rename
 * vault can still be opened by trying the current label and then the legacy one.
 * The next save rewraps it with the current label.
 */
export function openVaultWithFallbackForUnlock(
  blob: Omit<EncryptedVault, 'format'>,
  vaultKey: Uint8Array,
): OpenedVault {
  let firstError: unknown
  for (const format of [VAULT_FORMAT, LEGACY_VAULT_FORMAT] as const) {
    try {
      return openVaultForUnlock({ ...blob, format }, vaultKey)
    } catch (error) {
      firstError ??= error
    }
  }
  throw firstError
}

export function openVaultWithFallback(
  blob: Omit<EncryptedVault, 'format'>,
  vaultKey: Uint8Array,
): VaultData {
  return openVaultWithFallbackForUnlock(blob, vaultKey).data
}

export function newEntry(
  type: EntryType,
  fields: Partial<
    Omit<Entry, 'id' | 'type' | 'createdAt' | 'updatedAt' | 'tags' | 'favorite' | 'deletedAt'>
  > = {},
): Entry {
  const now = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    type,
    title: fields.title?.trim() || 'Untitled',
    username: fields.username,
    password: fields.password,
    url: fields.url,
    notes: fields.notes,
    card: fields.card,
    identity: fields.identity,
    passwordUpdatedAt: fields.passwordUpdatedAt ?? (fields.password ? now : undefined),
    tags: [],
    favorite: false,
    createdAt: now,
    updatedAt: now,
  }
}

export function touch(entry: Entry): Entry {
  return { ...entry, updatedAt: new Date().toISOString() }
}

/**
 * A stable identity for duplicate detection when importing. Imported managers
 * use their own IDs, so the same login must be recognised by its content.
 */
export function entryFingerprint(entry: Entry): string {
  const base = [entry.type, entry.title.trim().toLowerCase()]
  if (entry.type === 'login') {
    return [
      ...base,
      entry.username?.trim().toLowerCase() ?? '',
      entry.url?.trim().toLowerCase() ?? '',
    ].join('\u0000')
  }
  if (entry.type === 'note') {
    return [...base, entry.notes?.trim().toLowerCase() ?? ''].join('\u0000')
  }
  if (entry.type === 'card') {
    return [
      ...base,
      entry.card?.number?.trim() ?? '',
      entry.card?.holder?.trim().toLowerCase() ?? '',
      entry.card?.expiry?.trim() ?? '',
    ].join('\u0000')
  }
  return [
    ...base,
    entry.identity?.fullName?.trim().toLowerCase() ?? '',
    entry.identity?.email?.trim().toLowerCase() ?? '',
    entry.identity?.phone?.trim() ?? '',
  ].join('\u0000')
}

/** Remove trash-only metadata before an item returns to the active vault. */
function activeCopy(entry: Entry): Entry {
  const { deletedAt: _deletedAt, ...active } = entry
  return active
}

function historyCopy(entry: Entry): Entry {
  return activeCopy(entry)
}

/** Favorite and timestamp changes are not history-worthy content. */
function entryContentKey(entry: Entry): string {
  return JSON.stringify({
    type: entry.type,
    title: entry.title,
    username: entry.username ?? '',
    password: entry.password ?? '',
    url: entry.url ?? '',
    notes: entry.notes ?? '',
    card: entry.card ?? null,
    identity: entry.identity ?? null,
    tags: entry.tags,
  })
}

/**
 * Stamp a password change without treating unrelated edits as password edits.
 * Older entries have no passwordUpdatedAt; the audit falls back to updatedAt
 * until the password is next changed.
 */
function withPasswordTimestamp(existing: Entry | undefined, entry: Entry): Entry {
  const password = entry.password ?? ''
  if (!password) return entry
  if (!existing) {
    return entry.passwordUpdatedAt ? entry : { ...entry, passwordUpdatedAt: entry.updatedAt }
  }
  if (password !== (existing.password ?? '')) {
    return { ...entry, passwordUpdatedAt: entry.updatedAt }
  }
  if (!entry.passwordUpdatedAt && existing.passwordUpdatedAt) {
    return { ...entry, passwordUpdatedAt: existing.passwordUpdatedAt }
  }
  return entry
}

/** Newest first, capped so the encrypted vault cannot grow without bound. */
export function recordHistory(history: VaultHistory, entry: Entry): VaultHistory {
  const versions = history[entry.id] ?? []
  if (versions.some((version) => entryContentKey(version) === entryContentKey(entry))) {
    return history
  }
  return {
    ...history,
    [entry.id]: [historyCopy(entry), ...versions].slice(0, MAX_HISTORY_VERSIONS),
  }
}

/** Newest first, capped so permanent-delete markers cannot grow without bound. */
function capTombstones(tombstones: Tombstone[]): Tombstone[] {
  return [...tombstones]
    .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
    .slice(0, MAX_TOMBSTONES)
}

function addTombstone(tombstones: Tombstone[], id: string, deletedAt: string): Tombstone[] {
  return capTombstones([{ id, deletedAt }, ...tombstones.filter((item) => item.id !== id)])
}

export function upsertEntry(data: VaultData, entry: Entry, record = true): VaultData {
  const existing = data.entries.find((item) => item.id === entry.id)
  const tombstones = data.tombstones.filter((item) => item.id !== entry.id)
  const next = withPasswordTimestamp(existing, entry)
  if (!existing) {
    return { ...data, entries: [activeCopy(next), ...data.entries], tombstones }
  }

  const contentChanged = entryContentKey(existing) !== entryContentKey(next)
  return {
    ...data,
    entries: data.entries.map((item) => (item.id === entry.id ? activeCopy(next) : item)),
    history: record && contentChanged ? recordHistory(data.history, existing) : data.history,
    tombstones,
  }
}

export function trashEntry(data: VaultData, id: string): VaultData {
  const entry = data.entries.find((item) => item.id === id)
  if (!entry) return data

  const trashed: Entry = { ...activeCopy(entry), deletedAt: new Date().toISOString() }
  const nextTrash = [trashed, ...data.trash.filter((item) => item.id !== id)]
  const dropped = nextTrash.slice(MAX_TRASH_ITEMS)
  const tombstones = data.tombstones.filter((item) => item.id !== id)
  if (dropped.length === 0) {
    return {
      ...data,
      entries: data.entries.filter((item) => item.id !== id),
      trash: nextTrash,
      tombstones,
    }
  }

  const history = { ...data.history }
  for (const item of dropped) delete history[item.id]
  return {
    ...data,
    entries: data.entries.filter((item) => item.id !== id),
    trash: nextTrash.slice(0, MAX_TRASH_ITEMS),
    history,
    tombstones,
  }
}

export function restoreEntry(data: VaultData, id: string): VaultData {
  const trashed = data.trash.find((item) => item.id === id)
  if (!trashed) return data

  return {
    ...data,
    entries: [touch(activeCopy(trashed)), ...data.entries.filter((item) => item.id !== id)],
    trash: data.trash.filter((item) => item.id !== id),
    tombstones: data.tombstones.filter((item) => item.id !== id),
  }
}

export function deleteTrashedEntry(data: VaultData, id: string): VaultData {
  if (!data.trash.some((item) => item.id === id)) return data

  const history = { ...data.history }
  delete history[id]
  return {
    ...data,
    trash: data.trash.filter((item) => item.id !== id),
    history,
    tombstones: addTombstone(data.tombstones, id, new Date().toISOString()),
  }
}

export function restoreVersion(
  data: VaultData,
  entryId: string,
  versionUpdatedAt: string,
): VaultData {
  const current = data.entries.find((item) => item.id === entryId)
  const version = data.history[entryId]?.find((item) => item.updatedAt === versionUpdatedAt)
  if (!current || !version) return data

  const restored = touch(activeCopy(version))
  const passwordChanged = (restored.password ?? '') !== (current.password ?? '')
  const passwordUpdatedAt = restored.password
    ? passwordChanged
      ? restored.updatedAt
      : (current.passwordUpdatedAt ?? restored.passwordUpdatedAt ?? current.updatedAt)
    : undefined
  const next = passwordUpdatedAt ? { ...restored, passwordUpdatedAt } : restored
  return {
    ...data,
    entries: data.entries.map((item) => (item.id === entryId ? next : item)),
    history: recordHistory(data.history, current),
    tombstones: data.tombstones.filter((item) => item.id !== entryId),
  }
}

interface VaultItemState {
  entry: Entry
  deleted: boolean
  at: string
}

function itemStates(data: VaultData): Map<string, VaultItemState> {
  const states = new Map<string, VaultItemState>()
  for (const entry of data.entries) {
    states.set(entry.id, { entry, deleted: false, at: entry.updatedAt })
  }
  for (const entry of data.trash) {
    states.set(entry.id, {
      entry,
      deleted: true,
      at: entry.deletedAt ?? entry.updatedAt,
    })
  }
  return states
}

/**
 * Pick the newest state for one id. Active items use `updatedAt`; trashed
 * items use `deletedAt`. An edit made after a deletion on the other side
 * restores the item, while a deletion newer than the other side's edit wins.
 */
function chooseItemState(
  local: VaultItemState | undefined,
  remote: VaultItemState | undefined,
): VaultItemState | undefined {
  if (!local) return remote
  if (!remote) return local

  if (local.deleted === remote.deleted) {
    return local.at.localeCompare(remote.at) >= 0 ? local : remote
  }

  const active = local.deleted ? remote : local
  const deleted = local.deleted ? local : remote
  return active.at.localeCompare(deleted.at) >= 0 ? active : deleted
}

/**
 * Reconcile two vault snapshots after a server version conflict.
 *
 * Items are merged by id, so additions from either side survive. When both
 * sides hold the same id, the newest change wins. Concurrent edits to the same
 * active item keep the losing content in that item's version history.
 */
export function mergeVaultData(local: VaultData, remote: VaultData): VaultData {
  const localStates = itemStates(local)
  const remoteStates = itemStates(remote)
  const tombstonesById = new Map<string, Tombstone>()
  for (const tombstone of [...local.tombstones, ...remote.tombstones]) {
    const existing = tombstonesById.get(tombstone.id)
    if (!existing || tombstone.deletedAt.localeCompare(existing.deletedAt) > 0) {
      tombstonesById.set(tombstone.id, tombstone)
    }
  }

  const ids = new Set([
    ...localStates.keys(),
    ...remoteStates.keys(),
    ...tombstonesById.keys(),
  ])
  const entries: Entry[] = []
  const trash: Entry[] = []
  const losingVersions: Entry[] = []

  for (const id of ids) {
    const localState = localStates.get(id)
    const remoteState = remoteStates.get(id)
    const winner = chooseItemState(localState, remoteState)
    const tombstone = tombstonesById.get(id)

    if (tombstone) {
      if (!winner) continue
      const winnerAt = winner.deleted ? winner.at : winner.entry.updatedAt
      // A permanent deletion wins unless the surviving item was explicitly
      // restored or edited afterwards. A newer item supersedes the tombstone.
      if (winnerAt.localeCompare(tombstone.deletedAt) <= 0) continue
      tombstonesById.delete(id)
    }

    if (!winner) continue

    if (winner.deleted) {
      trash.push(winner.entry)
    } else {
      entries.push(activeCopy(winner.entry))
    }

    if (localState && remoteState && !localState.deleted && !remoteState.deleted) {
      const loser = winner === localState ? remoteState : localState
      if (entryContentKey(loser.entry) !== entryContentKey(winner.entry)) {
        losingVersions.push(historyCopy(loser.entry))
      }
    }
  }

  if (entries.length > MAX_ENTRIES) {
    throw new Error(
      'Merging these vaults would exceed the 10,000 item limit. Use Keep mine or Use server instead.',
    )
  }

  const history: VaultHistory = {}
  const historyIds = new Set([...Object.keys(local.history), ...Object.keys(remote.history)])
  for (const id of historyIds) {
    const byUpdatedAt = new Map<string, Entry>()
    for (const version of [...(local.history[id] ?? []), ...(remote.history[id] ?? [])]) {
      if (!byUpdatedAt.has(version.updatedAt)) byUpdatedAt.set(version.updatedAt, historyCopy(version))
    }
    const versions = [...byUpdatedAt.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_HISTORY_VERSIONS)
    if (versions.length > 0) history[id] = versions
  }

  for (const version of losingVersions) {
    const versions = history[version.id] ?? []
    if (versions.some((item) => entryContentKey(item) === entryContentKey(version))) continue
    history[version.id] = [activeCopy(version), ...versions]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_HISTORY_VERSIONS)
  }

  const mergedTrash = [...trash]
    .sort((a, b) => (b.deletedAt ?? b.updatedAt).localeCompare(a.deletedAt ?? a.updatedAt))
    .slice(0, MAX_TRASH_ITEMS)
  const keptIds = new Set([
    ...entries.map((entry) => entry.id),
    ...mergedTrash.map((entry) => entry.id),
  ])
  for (const id of Object.keys(history)) {
    if (!keptIds.has(id)) delete history[id]
  }

  return {
    version: VAULT_DATA_VERSION,
    entries,
    trash: mergedTrash,
    history,
    tombstones: capTombstones([...tombstonesById.values()]),
  }
}

export function sortTrash(entries: Entry[]): Entry[] {
  return [...entries].sort((a, b) =>
    (b.deletedAt ?? b.updatedAt).localeCompare(a.deletedAt ?? a.updatedAt),
  )
}

export function matchesQuery(entry: Entry, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const haystack = [
    entry.title,
    entry.username,
    entry.url,
    entry.notes,
    ...entry.tags,
    entry.card?.number,
    entry.card?.holder,
    entry.card?.expiry,
    entry.identity?.fullName,
    entry.identity?.email,
    entry.identity?.phone,
    entry.identity?.address,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return q.split(/\s+/).every((term) => haystack.includes(term))
}

export type EntrySort = 'title' | 'updated' | 'created'

export function sortEntries(entries: Entry[], sort: EntrySort = 'title'): Entry[] {
  return [...entries].sort((a, b) => {
    if (a.favorite !== b.favorite) return a.favorite ? -1 : 1
    if (sort === 'updated') return b.updatedAt.localeCompare(a.updatedAt)
    if (sort === 'created') return b.createdAt.localeCompare(a.createdAt)
    return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })
  })
}

export function hostOf(url: string | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url.includes('://') ? url : `https://${url}`).hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}
