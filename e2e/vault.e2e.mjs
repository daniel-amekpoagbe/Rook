import { BASE, artifactPath, launchBrowser } from './helpers.mjs'

const HANDLE = process.env.HANDLE ?? `e2e.${Date.now().toString().slice(-6)}@example.com`
const MASTER = 'mango-otter-vinyl-harbor-cobalt'
const PASSWORD = 'Tr0ub4dor&3-correct-horse'

const t0 = Date.now()
const log = (...args) => console.log(`• [${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...args)

const browser = await launchBrowser()
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
  origin: new URL(BASE).origin,
})
const page = await context.newPage()

const consoleErrors = []
page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()) })
page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`))
page.on('response', (r) => { if (r.status() >= 400) console.log('  ✗ response', r.status(), r.request().method(), r.url().slice(0, 120)) })

try {
  await page.goto(BASE, { waitUntil: 'networkidle' })
  await page.waitForSelector('input[name="handle"]', { timeout: 20000 })
  log('lock screen hydrated')

  await page.getByRole('button', { name: 'Create vault', exact: true }).click()
  await page.waitForSelector('input[name="confirm-password"]')
  await page.fill('input[name="handle"]', HANDLE)

  await page.fill('input[name="master-password"]', HANDLE)
  await page.fill('input[name="confirm-password"]', HANDLE)
  await page.getByRole('button', { name: 'Create encrypted vault' }).click()
  await page.waitForSelector("text=Your master password can't be your username.", { timeout: 5000 })
  log('password equal to username rejected locally')

  await page.fill('input[name="master-password"]', MASTER)
  await page.fill('input[name="confirm-password"]', MASTER)
  await page.getByRole('button', { name: 'Create encrypted vault' }).click()
  await page.waitForSelector('text=Your vault is unlocked', { timeout: 180000 })
  log('vault created and unlocked')

  const emptyBody = await page.locator('body').innerText()
  if (emptyBody.includes('⌘') || emptyBody.includes('Cmd/Ctrl')) {
    throw new Error('keyboard shortcut hints are still rendered')
  }
  if (/authenticator|two-factor|2FA/i.test(emptyBody)) {
    throw new Error('authenticator or 2FA UI is still rendered')
  }
  await page.keyboard.press('Control+K')
  const searchFocused = await page.evaluate(
    () => document.activeElement?.getAttribute('aria-label') === 'Search vault',
  )
  if (searchFocused) throw new Error('Ctrl+K still focuses the search field')
  await page.keyboard.press('Control+L')
  if (!(await page.getByText('Your vault is unlocked').isVisible())) {
    throw new Error('Ctrl+L still locks the vault')
  }
  log('keyboard shortcut hints and handlers are gone')

  await page.getByRole('main').getByRole('button', { name: 'Login', exact: true }).click()
  await page.waitForSelector('input[name="title"]', { timeout: 10000 })
  const editorBody = await page.locator('body').innerText()
  if (editorBody.includes('⌘') || editorBody.includes('Cmd/Ctrl')) {
    throw new Error('keyboard shortcut hints are still rendered in the editor')
  }
  if (/authenticator|two-factor|2FA/i.test(editorBody)) {
    throw new Error('authenticator or 2FA fields are still rendered in the editor')
  }
  await page.fill('input[name="title"]', 'GitHub')
  await page.fill('input[name="username"]', 'daniel@example.com')
  await page.fill('input[name="password"]', PASSWORD)
  await page.fill('input[name="url"]', 'https://github.com/login')
  await page.fill('textarea[name="notes"]', 'Personal account.')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.waitForSelector('h2:has-text("GitHub")', { timeout: 20000 })
  log('entry saved, detail view rendered')

  await page.waitForSelector('button:has-text("Copy password")', { timeout: 5000 })
  await page.getByRole('button', { name: 'Copy password', exact: true }).click()
  let copiedPassword = ''
  for (let attempt = 0; attempt < 20; attempt += 1) {
    copiedPassword = await page.evaluate(() => navigator.clipboard.readText())
    if (copiedPassword === PASSWORD) break
    await page.waitForTimeout(100)
  }
  if (copiedPassword !== PASSWORD) {
    throw new Error('Copy password did not put the password on the clipboard')
  }
  log('copy controls present and copy password works')

  await page.getByRole('button', { name: 'Security audit', exact: true }).click()
  await page.waitForSelector('text=Security audit', { timeout: 10000 })
  log('security audit opens')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  await page.screenshot({ path: artifactPath('e2e-vault.png') })

  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForSelector('text=Select an item', { timeout: 20000 })
  log('reload keeps the vault unlocked')

  await page.getByRole('button', { name: 'Lock vault' }).click()
  await page.waitForSelector('input[name="handle"]', { timeout: 20000 })
  log('explicit lock returns to the lock screen')

  await page.fill('input[name="handle"]', HANDLE)
  await page.fill('input[name="master-password"]', 'definitely-the-wrong-password')
  await page.locator('form').getByRole('button', { name: 'Unlock' }).click()
  await page.waitForSelector('text=Wrong master password.', { timeout: 180000 })
  log('wrong password rejected')

  await page.fill('input[name="master-password"]', MASTER)
  await page.locator('form').getByRole('button', { name: 'Unlock' }).click()
  await page.waitForSelector('text=Select an item', { timeout: 180000 })
  await page.waitForSelector('text=GitHub', { timeout: 10000 })
  log('correct password decrypts the persisted vault')

  await page.getByText('GitHub', { exact: true }).click()
  await page.waitForSelector('h2:has-text("GitHub")', { timeout: 10000 })
  log('login persists across lock/unlock')

  await page.getByRole('button', { name: 'New item' }).click()
  await page.getByRole('menuitem', { name: 'Login' }).click()
  await page.getByRole('button', { name: 'Generate' }).click()
  await page.waitForSelector('text=Password generator', { timeout: 5000 })
  log('generator modal opens')
  await page.keyboard.press('Escape')

  const themeButton = page.getByRole('button', { name: /Switch to dark theme/ })
  await themeButton.click()
  const dark = await page.evaluate(() => document.documentElement.dataset.theme)
  if (dark !== 'dark') throw new Error('theme toggle did not switch to dark')
  log('theme toggle switches to dark')
  await page.getByRole('button', { name: /Switch to light theme/ }).click()

  if (consoleErrors.length) {
    console.log('\nCONSOLE ERRORS:')
    for (const error of consoleErrors.slice(0, 12)) console.log('  !', error)
  } else {
    console.log('\nno console errors')
  }
  console.log('\nE2E_RESULT=PASS')
} catch (error) {
  console.error('\nE2E_RESULT=FAIL')
  console.error(error)
  await page.screenshot({ path: artifactPath('e2e-failure.png') }).catch(() => {})
  process.exitCode = 1
} finally {
  await browser.close()
}
