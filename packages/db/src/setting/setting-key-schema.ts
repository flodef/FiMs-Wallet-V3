import { z } from 'zod'

export const settingKeySchema = z.enum([
  'activeAccountId',
  'activeNetworkId',
  'apiEndpoint',
  'chainExplorer',
  'fimsCurrency',
  'fimsLastSeenTransaction',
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
