import { BASE, assertNoConsoleErrors, launchBrowser } from './helpers.mjs'

const HANDLE = process.env.HANDLE ?? `lockout.${Date.now().toString().slice(-6)}@example.com`
const MASTER = 'mango-otter-vinyl-harbor-cobalt'
const WRONG = 'wrong-password-for-lockout-test'

const browser = await launchBrowser()
const contextA = await browser.newContext({ viewport: { width: 1280, height: 800 } })
const pageA = await contextA.newPage()
const contextB = await browser.newContext({ viewport: { width: 1280, height: 800 } })
const pageB = await contextB.newPage()
const contextC = await browser.newContext({ viewport: { width: 1280, height: 800 } })
const pageC = await contextC.newPage()

const consoleErrors = []
for (const page of [pageA, pageB, pageC]) {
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
  const saved = pageA.getByRole('button', { name: 'I saved it' })
  if (await saved.isVisible().catch(() => false)) await saved.click()
  log('vault created')

  await pageA.getByRole('main').getByRole('button', { name: 'Login', exact: true }).click()
  await pageA.waitForSelector('input[name="title"]', { timeout: 10000 })
  await pageA.fill('input[name="title"]', 'Lockout before')
  await pageA.fill('input[name="password"]', 'Tr0ub4dor&3-correct-horse')
  await pageA.getByRole('button', { name: 'Save', exact: true }).click()
  await pageA.waitForSelector('h2:has-text("Lockout before")', { timeout: 20000 })
  log('item saved')

  await pageB.goto(BASE, { waitUntil: 'networkidle' })
  await pageB.waitForSelector('input[name="handle"]', { timeout: 20000 })
  await pageB.fill('input[name="handle"]', HANDLE)
  await pageB.fill('input[name="master-password"]', MASTER)
  await pageB.locator('form').getByRole('button', { name: 'Unlock vault' }).click()
  await pageB.waitForSelector('text=Lockout before', { timeout: 180000 })
  log('second session unlocked')

  // Spend the shared login budget from a third browser. The unlocked session
  // must still be able to save through its own re-authentication budget.
  await pageC.goto(BASE, { waitUntil: 'networkidle' })
  await pageC.waitForSelector('input[name="handle"]', { timeout: 20000 })
  await pageC.fill('input[name="handle"]', HANDLE)
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    await pageC.fill('input[name="master-password"]', WRONG)
    await pageC.locator('form').getByRole('button', { name: 'Unlock vault' }).click()
    await pageC
      .locator('[role="alert"]')
      .filter({ hasText: 'Wrong master password.' })
      .waitFor({ timeout: 180000 })
  }
  log('eight failed logins recorded')

  await pageC.fill('input[name="master-password"]', WRONG)
  await pageC.locator('form').getByRole('button', { name: 'Unlock vault' }).click()
  await pageC
    .locator('[role="alert"]')
    .filter({ hasText: 'Too many attempts.' })
    .waitFor({ timeout: 180000 })
  log('login is now locked out')

  await pageB.getByText('Lockout before', { exact: true }).click()
  await pageB.waitForSelector('h2:has-text("Lockout before")', { timeout: 10000 })
  await pageB.getByRole('button', { name: 'Edit', exact: true }).click()
  await pageB.waitForSelector('input[name="title"]', { timeout: 10000 })
  await pageB.fill('input[name="title"]', 'Lockout after')
  await pageB.getByRole('button', { name: 'Save', exact: true }).click()
  await pageB.waitForSelector('h2:has-text("Lockout after")', { timeout: 20000 })
  await pageB.waitForSelector('[data-sync="saved"]', { timeout: 20000 })
  if ((await pageB.locator('body').innerText()).includes('Too many attempts.')) {
    throw new Error('the login lockout blocked an authenticated save')
  }
  log('unlocked session saved while login was locked out')

  await pageB.reload({ waitUntil: 'networkidle' })
  await pageB.waitForSelector('text=Lockout after', { timeout: 30000 })
  log('save persisted through the lockout')

  assertNoConsoleErrors(consoleErrors)
  console.log('LOGIN_LOCKOUT=PASS')
} finally {
  await browser.close()
}
