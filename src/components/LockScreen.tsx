import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { friendlyError, useVault } from '~/lib/vault-context'
import { scorePassword } from '~/lib/strength'
import { Icon, Spinner, StrengthMeter, cx, useCopyToClipboard } from './ui'
import { RookMark } from './RookMark'

function PasswordField({
  id,
  value,
  onChange,
  placeholder,
  autoFocus,
  autoComplete,
  onEnter,
  name,
}: {
  id: string
  value: string
  onChange: (value: string) => void
  placeholder: string
  name: string
  autoFocus?: boolean
  autoComplete?: string
  onEnter?: () => void
}) {
  const [visible, setVisible] = useState(false)
  return (
    <div className="relative">
      <input
        id={id}
        name={name}
        className="field lock-field h-10 pr-11 font-mono text-[13px] tracking-[0.08em] placeholder:font-sans placeholder:tracking-normal"
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && onEnter) onEnter()
        }}
        placeholder={placeholder}
        autoFocus={autoFocus}
        autoComplete={autoComplete}
        spellCheck={false}
      />
      <button
        type="button"
        onClick={() => setVisible((prev) => !prev)}
        className="absolute top-1/2 right-1 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-[#5c6370] transition-colors hover:bg-black/5 hover:text-[#17191e]"
        aria-label={visible ? 'Hide password' : 'Show password'}
      >
        <Icon name={visible ? 'eyeOff' : 'eye'} size={15} />
      </button>
    </div>
  )
}

function BrandMark({ size = 'sm' }: { size?: 'sm' | 'lg' }) {
  return (
    <div className="flex items-center gap-2.5">
      <span
        className={cx(
          'flex items-center justify-center rounded-[10px] border border-white/50 bg-white/55 text-[#0a0b0e] backdrop-blur-md',
          size === 'lg' ? 'size-9' : 'size-8',
        )}
      >
        <RookMark className={size === 'lg' ? 'size-[21px]' : 'size-[18px]'} />
      </span>
      <span className={cx('font-semibold tracking-[-0.02em] text-ink', size === 'lg' ? 'text-[17px]' : 'text-[15px]')}>
        Rook
      </span>
    </div>
  )
}

export function LockScreen() {
  const {
    register,
    unlock,
    recoverMasterPassword,
    error,
    clearError,
    handle: knownHandle,
    newlyIssuedRecoveryKey,
  } = useVault()
  const { copied, copy } = useCopyToClipboard()
  const [mode, setMode] = useState<'unlock' | 'create' | 'recover'>('unlock')
  const [handle, setHandle] = useState(knownHandle ?? '')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [vaultRecoveryKey, setVaultRecoveryKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)

  useEffect(() => {
    if (knownHandle) setHandle(knownHandle)
  }, [knownHandle])

  const strength = useMemo(() => scorePassword(password), [password])

  async function submit(event?: FormEvent) {
    event?.preventDefault()
    if (busy) return
    setLocalError(null)
    clearError()

    const trimmedHandle = handle.trim()
    if (trimmedHandle.length < 3) {
      setLocalError('Choose a username with at least 3 characters.')
      return
    }
    if (!/^[a-zA-Z0-9._@-]+$/.test(trimmedHandle)) {
      setLocalError('Usernames can use letters, numbers, dots, dashes, underscores or an email address.')
      return
    }
    if (mode === 'recover' && !vaultRecoveryKey.trim()) {
      setLocalError('Enter your recovery key.')
      return
    }
    if (mode === 'create' || mode === 'recover') {
      if (password.length < 10) {
        setLocalError('Master password must be at least 10 characters.')
        return
      }
      if (password.toLowerCase() === trimmedHandle.toLowerCase()) {
        setLocalError("Your master password can't be your username.")
        return
      }
      if (password !== confirm) {
        setLocalError('Passwords do not match.')
        return
      }
      if (strength.score < 2) {
        const reason = strength.warnings[0] ? ` (${strength.warnings[0].toLowerCase()})` : ''
        setLocalError(`That password is too weak to protect a vault${reason}.`)
        return
      }
    }
    if (!password) {
      setLocalError('Enter your master password.')
      return
    }

    setBusy(true)
    try {
      if (mode === 'create') await register(handle.trim(), password)
      else if (mode === 'recover') {
        await recoverMasterPassword(handle.trim(), vaultRecoveryKey, password)
      } else {
        await unlock(handle.trim(), password)
      }
    } catch (caught) {
      setLocalError(friendlyError(caught))
    } finally {
      setBusy(false)
    }
  }

  const shownError = localError ?? error

  return (
    <div className="lock-screen relative min-h-dvh overflow-x-hidden overflow-y-auto bg-canvas">
      <div className="lock-screen-photo" aria-hidden="true" />

      <div className="relative z-10 flex min-h-dvh items-center justify-center px-6 py-8">
        <main className="w-full max-w-[440px]">
          <div className="mb-8">
            <BrandMark size="lg" />
          </div>

          <div className="mb-8">
            {mode !== 'recover' && (
              <p className="text-[11px] font-medium tracking-[0.16em] text-accent uppercase">
                {mode === 'create' ? 'New vault' : 'Welcome back'}
              </p>
            )}
            <h1 className="mt-3 text-[40px] leading-[1.05] font-semibold tracking-[-0.045em] text-ink sm:text-[46px]">
              {mode === 'create'
                ? 'Create your vault'
                : mode === 'recover'
                  ? 'Reset master password'
                  : 'Unlock Rook'}
            </h1>
            <p
              className={cx(
                'mt-3 text-[14px] leading-relaxed text-muted',
                mode === 'recover' ? 'max-w-none' : 'max-w-[36ch]',
              )}
            >
              {mode === 'create'
                ? 'One strong password, plus a zero-knowledge recovery key.'
                : mode === 'recover'
                  ? 'Use your recovery key to set a new master password.'
                  : 'Your key is derived here, then used to open the vault.'}
            </p>
          </div>

          <div className="mb-8 flex gap-6" aria-label="Vault access">
              {(
                [
                  ['unlock', 'Unlock'],
                  ['create', 'Create vault'],
                  ['recover', 'Recover'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => {
                    setMode(value)
                    setLocalError(null)
                    clearError()
                  }}
                  className={cx(
                    'border-b pb-1.5 text-[13px] font-medium transition-colors',
                    mode === value
                      ? 'border-ink text-ink'
                      : 'border-transparent text-muted hover:text-ink',
                  )}
                  aria-pressed={mode === value}
                >
                  {label}
                </button>
              ))}
            </div>
          <form onSubmit={submit} className="space-y-4">
            <div>
              <label htmlFor="handle" className="label">
                Username
              </label>
              <input
                id="handle"
                name="handle"
                className="field lock-field h-11"
                value={handle}
                onChange={(event) => setHandle(event.target.value)}
                placeholder="you@example.com"
                autoCapitalize="none"
                autoComplete="username"
                spellCheck={false}
                autoFocus={!handle}
              />
            </div>

            {mode === 'recover' && (
              <div>
                <label htmlFor="vault-recovery-key" className="label">
                  Recovery key
                </label>
                <input
                  id="vault-recovery-key"
                  name="vault-recovery-key"
                  className="field lock-field h-10 font-mono text-[12px] tracking-[0.06em]"
                  value={vaultRecoveryKey}
                  onChange={(event) => setVaultRecoveryKey(event.target.value)}
                  placeholder="xxxxx-xxxxx-xxxxx-…"
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
            )}

            <div>
              <div className="flex items-baseline justify-between">
                <label htmlFor="master-password" className="label">
                  {mode === 'recover' ? 'New master password' : 'Master password'}
                </label>
                {(mode === 'create' || mode === 'recover') && (
                  <span className="text-[10.5px] text-faint">10+ characters</span>
                )}
                {mode === 'unlock' && (
                  <button
                    type="button"
                    onClick={() => {
                      setMode('recover')
                      setPassword('')
                      setConfirm('')
                      setLocalError(null)
                      clearError()
                    }}
                    className="text-[11px] text-muted hover:text-ink"
                  >
                    Forgot password?
                  </button>
                )}
              </div>
              <PasswordField
                id="master-password"
                name="master-password"
                value={password}
                onChange={setPassword}
                placeholder={
                  mode === 'create' || mode === 'recover'
                    ? 'Choose a strong password'
                    : 'Enter your master password'
                }
                autoComplete={
                  mode === 'create' || mode === 'recover' ? 'new-password' : 'current-password'
                }
              />
              {(mode === 'create' || mode === 'recover') && password.length > 0 && (
                <div className="mt-2">
                  <StrengthMeter strength={strength} />
                </div>
              )}
            </div>

            {(mode === 'create' || mode === 'recover') && (
              <div>
                <label htmlFor="confirm-password" className="label">
                  Confirm password
                </label>
                <PasswordField
                  id="confirm-password"
                  name="confirm-password"
                  value={confirm}
                  onChange={setConfirm}
                  placeholder="Repeat your master password"
                  autoComplete="new-password"
                  onEnter={() => submit()}
                />
              </div>
            )}

            <button type="submit" className="btn-primary h-11 w-full text-[13px]" disabled={busy}>
              {busy ? (
                <>
                  <Spinner size={15} />
                  {mode === 'create'
                    ? 'Encrypting your vault…'
                    : mode === 'recover'
                      ? 'Recovering your vault…'
                      : 'Deriving your key…'}
                </>
              ) : mode === 'create' ? (
                <>
                  <Icon name="lock" size={15} />
                  Create encrypted vault
                </>
              ) : mode === 'recover' ? (
                <>
                  <Icon name="key" size={15} />
                  Reset master password
                </>
              ) : (
                <>
                  <Icon name="unlock" size={15} />
                  Unlock vault
                </>
              )}
            </button>
          </form>

            {newlyIssuedRecoveryKey && (
              <div className="mt-4 rounded-xl border border-warn/30 bg-warn/5 p-4">
                <p className="text-[12px] font-semibold text-ink">Your new recovery key</p>
                <p className="mt-1 text-[11.5px] leading-relaxed text-muted">
                  Save it now. It replaces the key you just used and cannot be shown again.
                </p>
                <div className="mt-2 flex gap-2">
                  <input
                    readOnly
                    value={newlyIssuedRecoveryKey}
                    aria-label="New recovery key"
                    className="field h-9 min-w-0 flex-1 font-mono text-[11px] tracking-[0.04em]"
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <button
                    type="button"
                    className="btn-secondary h-9 shrink-0 px-2.5 text-[12px]"
                    onClick={() => void copy(newlyIssuedRecoveryKey, 'lock-recovery')}
                  >
                    <Icon name={copied === 'lock-recovery' ? 'check' : 'copy'} size={13} />
                    {copied === 'lock-recovery' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            )}

            {shownError && (
              <div
                role="alert"
                className="mt-4 flex items-start gap-2 rounded-lg border border-danger/20 bg-danger-soft px-3 py-2.5 text-[12px] leading-relaxed text-danger"
              >
                <Icon name="alert" size={14} className="mt-0.5 shrink-0" />
                <span>{shownError}</span>
              </div>
            )}

            <p className="mt-4 text-center text-[11px] leading-relaxed text-faint">
              {mode === 'create'
                ? 'Your master password never leaves this browser.'
                : mode === 'recover'
                  ? 'Your recovery key unwraps the vault key in this browser and rotates to a new recovery key.'
                  : 'Only an authentication proof is sent. Your vault stays encrypted.'}
            </p>
        </main>
      </div>
    </div>
  )
}
