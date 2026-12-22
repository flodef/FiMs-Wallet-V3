import type { Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { testWalletMenuLabel, testWalletSeedPhrase } from '../fixtures/wallet.ts'
import { setupVaultPassword } from './vault.ts'

async function fillImportMnemonic(page: Page) {
  for (const [index, word] of testWalletSeedPhrase.entries()) {
    const name = (index + 1).toString()
    await page.getByRole('textbox', { exact: true, name }).click()
    await page.getByRole('textbox', { exact: true, name }).fill(word)
  }
}

// The index page groups entry paths into expandable option cards: 'I already
// have a wallet' opens a card whose inner action navigates to the import form.
async function navigateToImport(page: Page) {
  await page.getByRole('button', { name: 'I already have a wallet' }).click()
  await page.getByRole('button', { name: 'Import my recovery phrase' }).click()
}

// Beginner mode is the default shell now: every import lands on the simple
// account page, and the expert chrome these specs exercise only appears after
// opting in. Uses the real escape hatch (profile tab → expert switch) so the
// e2e suite covers that path too.
export async function enableExpertMode(page: Page) {
  await page.goto('/#/profile')
  await page.getByRole('button', { name: 'Switch to expert mode' }).click()
  await expect(page).toHaveURL(/#\/portfolio/)
}

export async function importExistingWallet(page: Page) {
  await page.goto('')
  await navigateToImport(page)
  await fillImportMnemonic(page)

  await page.getByRole('button', { name: 'Import wallet' }).click()
  await setupVaultPassword(page)
  await enableExpertMode(page)
  await expect(page.getByTestId('wallet-menu-trigger')).toContainText(testWalletMenuLabel)
}

export async function importExistingWalletUnsecured(page: Page) {
  await page.goto('')
  await navigateToImport(page)
  await fillImportMnemonic(page)

  await page.getByText('Advanced protection').click()
  await page.getByRole('radio', { name: 'Unsecured' }).click()
  await page.getByLabel(/confirm this wallet will not be protected/).fill('UNSECURED')
  await page.getByRole('button', { name: 'Import wallet' }).click()
  await expect(page.getByRole('heading', { name: 'Create app password' })).toBeHidden()
  await enableExpertMode(page)
  await expect(page.getByTestId('wallet-menu-trigger')).toContainText(testWalletMenuLabel)
}
