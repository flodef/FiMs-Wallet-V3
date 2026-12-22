import './resources.d.ts'
import './i18next.d.ts'

import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import enDbReact from '../locales/en/db-react.json' with { type: 'json' }
import enExplorer from '../locales/en/explorer.json' with { type: 'json' }
import enFims from '../locales/en/fims.json' with { type: 'json' }
import enOnboarding from '../locales/en/onboarding.json' with { type: 'json' }
import enPortfolio from '../locales/en/portfolio.json' with { type: 'json' }
import enRequest from '../locales/en/request.json' with { type: 'json' }
import enSettings from '../locales/en/settings.json' with { type: 'json' }
import enShell from '../locales/en/shell.json' with { type: 'json' }
import enSimple from '../locales/en/simple.json' with { type: 'json' }
import enTranslation from '../locales/en/translation.json' with { type: 'json' }
import enUi from '../locales/en/ui.json' with { type: 'json' }
import enVaultReact from '../locales/en/vault-react.json' with { type: 'json' }
import esDbReact from '../locales/es/db-react.json' with { type: 'json' }
import esExplorer from '../locales/es/explorer.json' with { type: 'json' }
import esFims from '../locales/es/fims.json' with { type: 'json' }
import esOnboarding from '../locales/es/onboarding.json' with { type: 'json' }
import esPortfolio from '../locales/es/portfolio.json' with { type: 'json' }
import esRequest from '../locales/es/request.json' with { type: 'json' }
import esSettings from '../locales/es/settings.json' with { type: 'json' }
import esShell from '../locales/es/shell.json' with { type: 'json' }
import esSimple from '../locales/es/simple.json' with { type: 'json' }
import esTranslation from '../locales/es/translation.json' with { type: 'json' }
import esUi from '../locales/es/ui.json' with { type: 'json' }
import esVaultReact from '../locales/es/vault-react.json' with { type: 'json' }
import frDbReact from '../locales/fr/db-react.json' with { type: 'json' }
import frExplorer from '../locales/fr/explorer.json' with { type: 'json' }
import frFims from '../locales/fr/fims.json' with { type: 'json' }
import frOnboarding from '../locales/fr/onboarding.json' with { type: 'json' }
import frPortfolio from '../locales/fr/portfolio.json' with { type: 'json' }
import frRequest from '../locales/fr/request.json' with { type: 'json' }
import frSettings from '../locales/fr/settings.json' with { type: 'json' }
import frShell from '../locales/fr/shell.json' with { type: 'json' }
import frSimple from '../locales/fr/simple.json' with { type: 'json' }
import frTranslation from '../locales/fr/translation.json' with { type: 'json' }
import frUi from '../locales/fr/ui.json' with { type: 'json' }
import frVaultReact from '../locales/fr/vault-react.json' with { type: 'json' }

i18n.use(initReactI18next).init({
  defaultNS: 'translation',
  fallbackLng: 'en',
  interpolation: {
    escapeValue: false,
  },
  lng: 'en',
  resources: {
    en: {
      'db-react': enDbReact,
      explorer: enExplorer,
      fims: enFims,
      onboarding: enOnboarding,
      portfolio: enPortfolio,
      request: enRequest,
      settings: enSettings,
      shell: enShell,
      simple: enSimple,
      translation: enTranslation,
      ui: enUi,
      'vault-react': enVaultReact,
    },
    es: {
      'db-react': esDbReact,
      explorer: esExplorer,
      fims: esFims,
      onboarding: esOnboarding,
      portfolio: esPortfolio,
      request: esRequest,
      settings: esSettings,
      shell: esShell,
      simple: esSimple,
      translation: esTranslation,
      ui: esUi,
      'vault-react': esVaultReact,
    },
    fr: {
      'db-react': frDbReact,
      explorer: frExplorer,
      fims: frFims,
      onboarding: frOnboarding,
      portfolio: frPortfolio,
      request: frRequest,
      settings: frSettings,
      shell: frShell,
      simple: frSimple,
      translation: frTranslation,
      ui: frUi,
      'vault-react': frVaultReact,
    },
  },
})

export { useTranslation } from 'react-i18next'
export { LANGUAGE_AUTO, resolveLanguage } from './resolve-language.ts'
export { useSupportedLanguages } from './use-supported-languages.ts'
export { i18n }
