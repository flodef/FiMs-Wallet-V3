import { z } from 'zod'

export const settingKeySchema = z.enum([
  'activeAccountId',
  'activeNetworkId',
  'apiEndpoint',
  'chainExplorer',
  'fimsCurrency',
  'fimsLastSeenTransaction',
  'fimsPrivacyHidden',
  'language',
  'privacyDevnetEnabled',
  'sendCapEur',
  'theme',
  'themeWallpaper',
  'uiMode',
  'vaultKey',
  'vaultPasskey',
  'vaultTotp',
  'withdrawalDestinations',
  'withdrawExchangeAddress',
  'withdrawExchangeProvider',
  'withdrawJupiterSpend',
])
