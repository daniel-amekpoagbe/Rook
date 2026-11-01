/**
 * A public deploy can create the first vault, then stops accepting accounts.
 * Local development and tests stay open. ROOK_ALLOW_REGISTRATION overrides both.
 *
 * Deployment dashboards sometimes preserve surrounding quotes or whitespace
 * when a value is pasted. Treat the common truthy/falsy spellings as flags so a
 * value like " TRUE " cannot silently leave a server closed.
 */
function parseRegistrationFlag(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  const normalized = value.trim().replace(/^['"]|['"]$/g, '').toLowerCase()
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true
  if (['false', '0', 'no', 'off'].includes(normalized)) return false
  return undefined
}

export function registrationAllowed(input: {
  flag: string | undefined
  publicDeployment: boolean
  userCount: number
}): boolean {
  const flag = parseRegistrationFlag(input.flag)
  if (flag === true) return true
  if (flag === false) return false
  if (!input.publicDeployment) return true
  return input.userCount === 0
}
