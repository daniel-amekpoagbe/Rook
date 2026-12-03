import { BASE, assertNoConsoleErrors, artifactPath, launchBrowser } from './helpers.mjs'

const HANDLE = process.env.HANDLE ?? `session.${Date.now().toString().slice(-6)}@example.com`
const MASTER = 'mango-otter-vinyl-harbor-cobalt'
const NEXT = 'copper-lantern-orbit-velvet-meadow'

const browser = await launchBrowser()
const contextA = await browser.newContext({ viewport: { width: 1280, height: 800 } })
const pageA = await contextA.newPage()
const contextB = await browser.newContext({ viewport: { width: 1280, height: 800 } })
const pageB = await contextB.newPage()

const consoleErrors = []
for (const page of [pageA, pageB]) {
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`))
}

const log = (...args) => console.log('•', ...args)

try {
  await pageA.goto(BASE, { waitUntil: 'networkidle' })
  await pageA.waitForSelector('input[name="handle"]', { timeout: 20000 })
  await pageA.getByRole('button', { name: 'Create vault', exact: true }).click()
  await pageA.waitForSelector('input[name="confirm-password"]')
  await pageA.fill('input[name="handle"]', HANDLE)
  await pageA.fill('input[name="master-password"]', MASTER)
  await pageA.fill('input[name="confirm-password"]', MASTER)
  await pageA.getByRole('button', { name: 'Create encrypted vault' }).click()
  await pageA.waitForSelector('text=Your vault is unlocked', { timeout: 180000 })
  log('vault created')

  const saved = pageA.getByRole('button', { name: 'I saved it' })
  if (await saved.isVisible().catch(() => false)) await saved.click()

  await pageB.goto(BASE, { waitUntil: 'networkidle' })
  await pageB.waitForSelector('input[name="handle"]', { timeout: 20000 })
  await pageB.fill('input[name="handle"]', HANDLE)
  await pageB.fill('input[name="master-password"]', MASTER)
  await pageB.locator('form').getByRole('button', { name: 'Unlock vault' }).click()
  await pageB.waitForSelector('text=Your vault is unlocked', { timeout: 180000 })
  log('second session unlocked')

  await pageA.getByRole('button', { name: 'Settings', exact: true }).first().click()
  await pageA.waitForSelector('#current-master-password', { timeout: 10000 })
  await pageA.fill('#current-master-password', MASTER)
  await pageA.fill('#next-master-password', NEXT)
  await pageA.fill('#confirm-master-password', NEXT)
  await pageA.getByRole('button', { name: 'Change password', exact: true }).click()
  await pageA.waitForSelector('text=Master password changed.', { timeout: 180000 })
  log('master password rotated in the first session')

  // The rotating tab received a fresh cookie and stays signed in.
  await pageA.reload({ waitUntil: 'networkidle' })
  await pageA.waitForSelector('text=Your vault is unlocked', { timeout: 30000 })
  log('rotating tab kept its new session')

  // Every other session was revoked.
  await pageB.reload({ waitUntil: 'networkidle' })
  await pageB.waitForSelector('input[name="handle"]', { timeout: 30000 })
  const stillUnlocked = await pageB
    .getByText('Your vault is unlocked')
    .isVisible()
    .catch(() => false)
  if (stillUnlocked) throw new Error('the second session survived the password change')
  log('second session was signed out')

  // The old password no longer opens the account; the new one does.
  await pageB.fill('input[name="handle"]', HANDLE)
  await pageB.fill('input[name="master-password"]', MASTER)
  await pageB.locator('form').getByRole('button', { name: 'Unlock vault' }).click()
  await pageB.waitForSelector('text=Wrong master password.', { timeout: 180000 })
  log('old password rejected')

  await pageB.fill('input[name="master-password"]', NEXT)
  await pageB.locator('form').getByRole('button', { name: 'Unlock vault' }).click()
  await pageB.waitForSelector('text=Your vault is unlocked', { timeout: 180000 })
  log('new password works')

  await pageA.screenshot({ path: artifactPath('e2e-session-revocation.png') })
  assertNoConsoleErrors(consoleErrors)
  console.log('SESSION_REVOCATION=PASS')
} finally {
  await browser.close()
}
