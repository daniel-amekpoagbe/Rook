import { BASE, artifactPath, assertNoConsoleErrors, launchBrowser } from './helpers.mjs'

const HANDLE = process.env.HANDLE ?? `folders.${Date.now().toString().slice(-6)}@example.com`
const MASTER = 'mango-otter-vinyl-harbor-cobalt'

const browser = await launchBrowser()
const context = await browser.newContext({ viewport: { width: 1280, height: 850 } })
const page = await context.newPage()

const consoleErrors = []
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text())
})
page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`))

const log = (...args) => console.log('•', ...args)

async function createFolder(name) {
  await page.getByRole('button', { name: 'New folder', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'New folder' })
  await dialog.waitFor()
  await dialog.locator('#folder-name').fill(name)
  await dialog.getByRole('button', { name: 'Create folder', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
}

async function openAllItems() {
  await page.getByRole('button', { name: /^All items, / }).click()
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
  const saved = page.getByRole('button', { name: 'I saved it' })
  if (await saved.isVisible().catch(() => false)) await saved.click()
  log('vault created')

  await createFolder('Acme')
  await page.getByRole('button', { name: /^Acme, 0 items$/ }).waitFor()
  await page.getByText('No items in Acme').first().waitFor()
  log('client folder created and selected')

  await page.getByRole('button', { name: 'New item' }).click()
  await page.getByRole('menuitem', { name: 'Login' }).click()
  await page.waitForSelector('input[name="title"]')
  await page.fill('input[name="title"]', 'Acme Database')
  await page.fill('input[name="username"]', 'db-admin')
  await page.fill('input[name="password"]', 'Tr0ub4dor&3-correct-horse')
  await page.fill('input[name="url"]', 'https://db.acme.example')
  if ((await page.locator('#entry-folder').inputValue()) === '') {
    throw new Error('new item did not inherit the active folder')
  }
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.waitForSelector('h2:has-text("Acme Database")', { timeout: 20000 })
  await page.getByRole('button', { name: /^Acme, 1 item$/ }).waitFor()
  await page.getByRole('main').getByText('Acme', { exact: true }).waitFor()
  log('item created inside the client folder')

  await createFolder('Globex')
  await page.getByRole('button', { name: /^Globex, 0 items$/ }).waitFor()
  await page.getByText('No items in Globex').first().waitFor()
  log('second folder created')

  await openAllItems()
  await page
    .getByRole('region', { name: 'Item list' })
    .getByRole('button', { name: /^Acme Database/ })
    .click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.waitForSelector('#entry-folder')
  await page.locator('#entry-folder').selectOption({ label: 'Globex' })
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.waitForSelector('h2:has-text("Acme Database")', { timeout: 20000 })
  await page.getByRole('button', { name: /^Globex, 1 item$/ }).waitFor()
  await page.getByRole('button', { name: /^Acme, 0 items$/ }).waitFor()
  await page.getByRole('main').getByText('Globex', { exact: true }).waitFor()
  log('item moved between folders')

  await page.getByRole('button', { name: /^Acme, 0 items$/ }).click()
  await page.getByText('No items in Acme').first().waitFor()
  await page.getByRole('button', { name: /^Globex, 1 item$/ }).click()
  await page.getByText('Acme Database', { exact: true }).waitFor()
  log('folder filter scopes the item list')

  await page.getByRole('button', { name: 'Manage Globex', exact: true }).click()
  const rename = page.getByRole('dialog', { name: 'Rename folder' })
  await rename.waitFor()
  await rename.locator('#folder-name').fill('Globex Ltd')
  await rename.getByRole('button', { name: 'Save', exact: true }).click()
  await rename.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: /^Globex Ltd, 1 item$/ }).waitFor()
  log('folder renamed')

  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: 'Open navigation' }).click()
  await page.getByRole('button', { name: /^Globex Ltd, 1 item$/ }).waitFor()
  await page.screenshot({ path: artifactPath('folders-mobile.png') })
  await page
    .getByRole('complementary')
    .getByRole('button', { name: 'Close navigation' })
    .click()
  await page.setViewportSize({ width: 1280, height: 850 })
  log('folders work in the narrow layout')

  await page.getByRole('button', { name: 'New folder', exact: true }).click()
  const duplicate = page.getByRole('dialog', { name: 'New folder' })
  await duplicate.waitFor()
  await duplicate.locator('#folder-name').fill('globex ltd')
  await duplicate.getByRole('button', { name: 'Create folder', exact: true }).click()
  await duplicate.getByText('A folder with that name already exists.').waitFor()
  await duplicate.getByRole('button', { name: 'Cancel', exact: true }).click()
  log('duplicate folder names are rejected')

  await page.getByRole('button', { name: 'Manage Globex Ltd', exact: true }).click()
  const remove = page.getByRole('dialog', { name: 'Rename folder' })
  await remove.waitFor()
  await remove.getByRole('button', { name: 'Delete folder', exact: true }).click()
  await remove.getByText(/1 item will move to All items/).waitFor()
  await remove.getByRole('button', { name: 'Delete folder', exact: true }).click()
  await remove.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: /^All items, 1 item$/ }).waitFor()
  await page
    .getByRole('region', { name: 'Item list' })
    .getByRole('button', { name: /^Acme Database/ })
    .click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.waitForSelector('#entry-folder')
  if ((await page.locator('#entry-folder').inputValue()) !== '') {
    throw new Error('deleted folder left the item filed')
  }
  log('deleting a folder unfiles its items without deleting them')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()

  assertNoConsoleErrors(consoleErrors)
  console.log('FOLDERS_RESULT=PASS')
} finally {
  await browser.close()
}
