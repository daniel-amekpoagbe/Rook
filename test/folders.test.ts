import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addFolder,
  emptyVault,
  MAX_FOLDERS,
  mergeFolders,
  mergeVaultData,
  newEntry,
  normalizeFolderRefs,
  parseVaultData,
  removeFolder,
  renameFolder,
  VAULT_DATA_VERSION,
  type Folder,
  type VaultData,
} from '../src/lib/vault'

const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-02-01T00:00:00.000Z'

function folder(id: string, name: string, updatedAt = T0): Folder {
  return { id, name, createdAt: T0, updatedAt }
}

function withFolder(entry: ReturnType<typeof newEntry>, folderId: string) {
  return { ...entry, folderId }
}

test('folders are created with trimmed unique names', () => {
  const data = addFolder(emptyVault(), folder('f1', '  Acme  '))
  assert.equal(data.folders[0]?.name, 'Acme')
  assert.throws(() => addFolder(data, folder('f2', 'acme')), /FOLDER_EXISTS/)
  assert.throws(() => addFolder(data, folder('f2', '   ')), /FOLDER_NAME_REQUIRED/)
})

test('folder creation is capped', () => {
  let data = emptyVault()
  for (let index = 0; index < MAX_FOLDERS; index += 1) {
    data = addFolder(data, folder(`f${index}`, `Folder ${index}`))
  }
  assert.throws(() => addFolder(data, folder('overflow', 'Overflow')), /FOLDER_LIMIT/)
})

test('renaming a folder keeps names unique', () => {
  const data = addFolder(addFolder(emptyVault(), folder('f1', 'Acme')), folder('f2', 'Globex'))
  const renamed = renameFolder(data, 'f1', ' Acme Corp ', T1)
  assert.equal(renamed.folders.find((item) => item.id === 'f1')?.name, 'Acme Corp')
  assert.equal(renamed.folders.find((item) => item.id === 'f1')?.updatedAt, T1)
  assert.throws(() => renameFolder(renamed, 'f1', 'globex', T1), /FOLDER_EXISTS/)
})

test('deleting a folder unfiles entries, trash, and history', () => {
  const active = withFolder(newEntry('login', { title: 'Database', password: 'secret' }), 'f1')
  const trashed = {
    ...withFolder(newEntry('login', { title: 'Old API' }), 'f1'),
    id: 'trashed',
    deletedAt: T1,
  }
  const data: VaultData = {
    ...emptyVault(),
    folders: [folder('f1', 'Acme'), folder('f2', 'Globex')],
    entries: [active],
    trash: [trashed],
    history: {
      [active.id]: [{ ...active, title: 'Database (old)', updatedAt: T1 }],
    },
  }

  const without = removeFolder(data, 'f1')
  assert.deepEqual(without.folders.map((item) => item.id), ['f2'])
  assert.equal('folderId' in without.entries[0]!, false)
  assert.equal('folderId' in without.trash[0]!, false)
  assert.equal('folderId' in without.history[active.id]![0]!, false)
})

test('folder merges keep the newest rename and deduplicate ids', () => {
  const merged = mergeFolders(
    [folder('f1', 'Acme', T0), folder('f1', 'Acme old', T0)],
    [folder('f1', 'Acme Corp', T1), folder('f2', 'Globex', T0)],
  )
  assert.equal(merged.length, 2)
  assert.equal(merged.find((item) => item.id === 'f1')?.name, 'Acme Corp')
})

test('vault merges drop references to folders that do not exist', () => {
  const local = {
    ...emptyVault(),
    folders: [folder('f1', 'Acme')],
    entries: [withFolder(newEntry('login', { title: 'Local' }), 'f1')],
  }
  const remote = {
    ...emptyVault(),
    entries: [withFolder(newEntry('login', { title: 'Remote' }), 'missing')],
  }

  const merged = mergeVaultData(local, remote)
  assert.equal(merged.folders.length, 1)
  assert.equal(merged.entries.length, 2)
  assert.equal(merged.entries.some((entry) => entry.folderId === 'missing'), false)
})

test('a version 8 vault gains an empty folder list', () => {
  const v8 = {
    version: 8,
    entries: [newEntry('login', { title: 'Legacy' })],
    trash: [],
    history: {},
    tombstones: [],
  }
  const parsed = parseVaultData(v8)
  assert.equal(parsed.version, VAULT_DATA_VERSION)
  assert.deepEqual(parsed.folders, [])
  assert.equal(parsed.entries[0]?.folderId, undefined)
})

test('duplicate and dangling folder references are normalized', () => {
  const entry = withFolder(newEntry('login', { title: 'Dangling' }), 'gone')
  const data: VaultData = {
    ...emptyVault(),
    folders: [folder('f1', 'Acme'), folder('f1', 'Acme duplicate')],
    entries: [entry, withFolder(newEntry('login', { title: 'Kept' }), 'f1')],
  }

  const normalized = normalizeFolderRefs(data)
  assert.equal(normalized.folders.length, 1)
  assert.equal(normalized.folders[0]?.name, 'Acme')
  assert.equal('folderId' in normalized.entries[0]!, false)
  assert.equal(normalized.entries[1]?.folderId, 'f1')
})

test('folders with the same name are merged and their items remapped', () => {
  const data: VaultData = {
    ...emptyVault(),
    folders: [
      { id: 'first', name: 'Acme', createdAt: T1, updatedAt: T1 },
      { id: 'second', name: 'acme', createdAt: T0, updatedAt: T0 },
    ],
    entries: [withFolder(newEntry('login', { title: 'Database' }), 'second')],
  }

  const normalized = normalizeFolderRefs(data)
  assert.equal(normalized.folders.length, 1)
  assert.equal(normalized.folders[0]?.id, 'second')
  assert.equal(normalized.entries[0]?.folderId, 'second')
})
