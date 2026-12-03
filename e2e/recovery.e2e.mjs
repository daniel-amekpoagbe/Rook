import { BASE, artifactPath, launchBrowser } from './helpers.mjs'

const HANDLE = process.env.HANDLE ?? `recover.${Date.now().toString().slice(-6)}@example.com`
const MASTER = 'mango-otter-vinyl-harbor-cobalt'
const RECOVERED = 'harbor-cobalt-mango-otter-vinyl'
const OTHER = 'cobalt-harbor-vinyl-mango-otter'

const t0 = Date.now()
const log = (...args) => console.log(`• [${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...args)

const browser = await launchBrowser()
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
const page = await context.newPage()

const consoleErrors = []
const requestBodies = []
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text())
})
page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`))
page.on('request', (request) => {
  const body = request.postData()
  if (body) requestBodies.push(body)
})

async function readIssuedRecoveryKey() {
  const banner = page.getByRole('alertdialog', { name: 'Save your recovery key' })
  await banner.waitFor({ timeout: 20000 })
  const key = (await banner.getByLabel('New recovery key').inputValue()).trim()
  if (!/^[0-9a-f]{5}(-[0-9a-f]{5}){7}$/.test(key)) {
    throw new Error(`unexpected recovery key: ${key}`)
  }
  return key
}

async function dismissIssuedRecoveryKey() {
  const banner = page.getByRole('alertdialog', { name: 'Save your recovery key' })
  await banner.getByRole('button', { name: 'I saved it' }).click()
  await banner.waitFor({ state: 'detached', timeout: 5000 })
}

async function lock() {
  await page.getByRole('button', { name: 'Lock vault' }).click()
  await page.waitForSelector('input[name="handle"]', { timeout: 20000 })
}

async function fillLogin(password) {
  await page.fill('input[name="handle"]', HANDLE)
  await page.fill('input[name="master-password"]', password)
}

try {
  await page.goto(BASE, { waitUntil: 'networkidle' })
  await page.waitForSelector('input[name="handle"]', { timeout: 20000 })

  await page.getByRole('button', { name: 'Create vault', exact: true }).click()
  await page.waitForSelector('input[name="confirm-password"]')
  await page.fill('input[name="handle"]', HANDLE)
  await page.fill('input[name="master-password"]', MASTER)
  await page.fill('input[name="confirm-password"]', MASTER)
  await page.getByRole('button', { name: 'Create encrypted vault' }).click()
  await page.waitForSelector('text=Your vault is unlocked', { timeout: 180000 })
  log('vault created')

  const firstKey = await readIssuedRecoveryKey()
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForSelector('input[aria-label="Search vault"]', { timeout: 20000 })
  const restoredKey = await readIssuedRecoveryKey()
  if (restoredKey !== firstKey) throw new Error('the issued recovery key was not restored after reload')
  await dismissIssuedRecoveryKey()
  log('first recovery key survived a reload and was dismissed')

  await page.getByRole('main').getByRole('button', { name: 'Login', exact: true }).click()
  await page.waitForSelector('input[name="title"]', { timeout: 10000 })
  await page.fill('input[name="title"]', 'Recovery survives re-key')
  await page.fill('input[name="username"]', 'daniel@example.com')
  await page.fill('input[name="password"]', 'Tr0ub4dor&3-correct-horse')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.waitForSelector('h2:has-text("Recovery survives re-key")', { timeout: 20000 })
  log('entry saved')

  await lock()
  await page.getByRole('button', { name: 'Recover', exact: true }).click()
  await page.waitForSelector('input[name="vault-recovery-key"]', { timeout: 10000 })
  await fillLogin(RECOVERED)
  await page.fill('input[name="vault-recovery-key"]', firstKey)
  await page.fill('input[name="confirm-password"]', RECOVERED)
  await page.getByRole('button', { name: 'Reset master password' }).click()
  await page.waitForSelector('text=Recovery survives re-key', { timeout: 180000 })
  log('vault recovered with the first key and the old entry is readable')

  const secondKey = await readIssuedRecoveryKey()
  if (secondKey === firstKey) throw new Error('recovery key was not rotated')
  await dismissIssuedRecoveryKey()
  log('recovery key rotated and dismissed')

  await lock()
  await fillLogin(MASTER)
  await page.locator('form').getByRole('button', { name: 'Unlock' }).click()
  await page.waitForSelector('text=Wrong master password.', { timeout: 180000 })
  log('old master password no longer works')

  await fillLogin(RECOVERED)
  await page.locator('form').getByRole('button', { name: 'Unlock' }).click()
  await page.waitForSelector('text=Recovery survives re-key', { timeout: 180000 })
  log('new master password unlocks the vault')

  await lock()
  await page.getByRole('button', { name: 'Recover', exact: true }).click()
  await page.waitForSelector('input[name="vault-recovery-key"]', { timeout: 10000 })
  await fillLogin(OTHER)
  await page.fill('input[name="vault-recovery-key"]', firstKey)
  await page.fill('input[name="confirm-password"]', OTHER)
  await page.getByRole('button', { name: 'Reset master password' }).click()
  await page.waitForSelector('text=That recovery key is not valid for this account.', {
    timeout: 180000,
  })
  log('the replaced recovery key is rejected')

  await page.getByRole('button', { name: 'Unlock', exact: true }).click()
  await fillLogin(RECOVERED)
  await page.locator('form').getByRole('button', { name: 'Unlock' }).click()
  await page.waitForSelector('text=Recovery survives re-key', { timeout: 180000 })
  log('vault still opens with the new key after a failed recovery attempt')

  for (const body of requestBodies) {
    if (body.includes(firstKey) || body.includes(secondKey)) {
      throw new Error('a plaintext recovery key was sent to the server')
    }
  }
  log('no plaintext recovery key appeared in any request body')

  await page.screenshot({ path: artifactPath('e2e-recovery.png') })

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
  await page.screenshot({ path: artifactPath('e2e-recovery-failure.png') }).catch(() => {})
  process.exitCode = 1
} finally {
  await browser.close()
}
