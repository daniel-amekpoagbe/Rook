import { useEffect, useState } from 'react'
import { MAX_FOLDERS, type Folder } from '~/lib/vault'
import { Modal } from './ui'

export type FolderDialogValue = { mode: 'create' } | { mode: 'edit'; folder: Folder }

export function FolderDialog({
  value,
  folders,
  itemCount,
  onClose,
  onSave,
  onDelete,
}: {
  value: FolderDialogValue | null
  folders: Folder[]
  itemCount: number
  onClose: () => void
  /** Return an error message, or null when the folder was saved. */
  onSave: (name: string) => string | null
  onDelete: (folder: Folder) => void
}) {
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)

  useEffect(() => {
    if (!value) return
    setName(value.mode === 'edit' ? value.folder.name : '')
    setError(null)
    setConfirmDelete(false)
  }, [value])

  const editing = value?.mode === 'edit' ? value.folder : null

  function save() {
    const trimmed = name.trim()
    if (!trimmed) {
      setError('Enter a folder name.')
      return
    }
    if (trimmed.length > 80) {
      setError('Keep the folder name under 80 characters.')
      return
    }
    if (
      folders.some(
        (folder) =>
          folder.id !== editing?.id &&
          folder.name.toLowerCase() === trimmed.toLowerCase(),
      )
    ) {
      setError('A folder with that name already exists.')
      return
    }
    if (!editing && folders.length >= MAX_FOLDERS) {
      setError(`Folders are limited to ${MAX_FOLDERS}.`)
      return
    }
    const problem = onSave(trimmed)
    if (problem) setError(problem)
  }

  return (
    <Modal
      open={Boolean(value)}
      onClose={onClose}
      title={editing ? 'Rename folder' : 'New folder'}
      description={
        editing
          ? 'Rename this folder. Items stay in it.'
          : 'Group credentials by client, project, or whatever keeps them together.'
      }
      width="max-w-sm"
    >
      <label htmlFor="folder-name" className="label">
        Folder name
      </label>
      <input
        id="folder-name"
        name="folder-name"
        className="field"
        value={name}
        onChange={(event) => {
          setName(event.target.value)
          setError(null)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') save()
        }}
        placeholder="e.g. Acme Corp"
        maxLength={80}
        autoFocus
      />
      {error && <p className="mt-1.5 text-[11.5px] text-danger">{error}</p>}

      {editing && confirmDelete ? (
        <>
          <div className="mt-4 rounded-lg border border-danger/20 bg-danger-soft px-3 py-2.5 text-[12px] leading-relaxed text-danger">
            Delete <span className="font-medium">{editing.name}</span>?{' '}
            {itemCount === 0
              ? 'The folder is empty.'
              : `${itemCount} ${itemCount === 1 ? 'item' : 'items'} will move to All items.`}{' '}
            The items themselves are not deleted.
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setConfirmDelete(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-danger-solid"
              onClick={() => onDelete(editing)}
            >
              Delete folder
            </button>
          </div>
        </>
      ) : (
        <div className="mt-5 flex items-center justify-between gap-2">
          <div>
            {editing && (
              <button
                type="button"
                className="btn-quiet text-danger"
                onClick={() => setConfirmDelete(true)}
              >
                Delete folder
              </button>
            )}
          </div>
          <div className="flex gap-2">
            <button type="button" className="btn-secondary" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="btn-primary" onClick={save}>
              {editing ? 'Save' : 'Create folder'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  )
}
