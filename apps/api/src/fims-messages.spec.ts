import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fimsSessionMessage } from './services/auth/service.js'

// The API auth message formats are built in TWO places: the server
// (service.ts / helpers.ts) verifies signatures over messages the client
// (feature-fims/fims-api.ts + solana-client/fims-session.ts) constructs
// byte-identically. A drift in either copy silently breaks login — or
// worse, makes a signature valid on one side but not the other (audit
// L-11). This spec diffs the literal fragments.
const CLIENT_API = readFileSync(
  join(import.meta.dirname, '../../../packages/solana-client/src/fims-session.ts'),
  'utf-8',
)
const CLIENT_FIMS_API = readFileSync(
  join(import.meta.dirname, '../../../packages/feature-fims/src/fims-api.ts'),
  'utf-8',
)
const SERVER_AUTH = readFileSync(join(import.meta.dirname, 'services/auth/service.ts'), 'utf-8')
const SERVER_HELPERS = readFileSync(join(import.meta.dirname, 'routes/fims/helpers.ts'), 'utf-8')

// Fragments contain real newlines in the built message but `\n` escapes in
// source template literals — compare in the escaped form.
const escaped = (text: string) => text.replace(/\n/g, '\\n')
const interpolate = (name: string) => `\${${name}}`

describe('fims-messages', () => {
  describe('expected behavior', () => {
    it('should keep the v2 session message byte-identical between client and server', () => {
      // ARRANGE
      expect.assertions(7)
      const built = fimsSessionMessage('HOST', 'ADDR', 'NONCE', 'ISSUED')
      // Compare per LINE — the client builder concatenates several string
      // literals, so multi-line fragments are not contiguous in source but
      // every literal line-fragment is.
      const literals = built
        .split('\n')
        .flatMap((line) => line.split(/HOST|ADDR|NONCE|ISSUED/))
        .filter((part) => part.trim().length > 0)

      // ACT
      const missing = literals.filter((part) => !CLIENT_API.includes(escaped(part)))

      // ASSERT
      expect(literals.length).toBeGreaterThan(3)
      expect(missing).toEqual([])
      // And the four placeholders must be interpolated in the same order —
      // a swapped Nonce/Issued-At is a real signature-mismatch bug.
      const clientFn = CLIENT_API.match(/function fimsSessionMessage[\s\S]*?return \(([\s\S]*?)\)\n}/)?.[1] ?? ''
      for (const field of [
        `host: ${interpolate('host')}`,
        `address: ${interpolate('address')}`,
        `nonce: ${interpolate('nonce')}`,
        `issued-at: ${interpolate('issuedAt')}`,
      ]) {
        expect(clientFn).toContain(field)
      }
      expect(clientFn.indexOf('nonce')).toBeLessThan(clientFn.indexOf('issued-at'))
    })

    it('should keep the auth protocol prefixes identical on both sides', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT & ASSERT — every protocol-tagged family must appear in the
      // client source exactly as the server verifies it.
      expect(CLIENT_FIMS_API).toContain('fims-wallet-v3\\n')
      expect(CLIENT_FIMS_API).toContain('fims-confirm\\n')
      // The link-address consent message shares the request prefix.
      expect(SERVER_HELPERS).toContain('fims-wallet-v3\\nlink-address')
    })

    it('should keep the link-address message shape identical on both sides', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT & ASSERT
      const linkShape = `fims-wallet-v3\\nlink-address\\n${interpolate('userId')}\\n${interpolate('address')}`
      expect(CLIENT_FIMS_API).toContain(linkShape)
      expect(`${SERVER_AUTH}${SERVER_HELPERS}`).toContain(linkShape)
    })

    it('should keep the ballot message shape identical on both sides', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT & ASSERT
      const voteShape = `fims-wallet-v3\\nvote\\n${interpolate('voteId')}\\n${interpolate('optionId')}\\n${interpolate('address')}\\n${interpolate('ts')}\\n${interpolate('nonce')}`
      expect(CLIENT_FIMS_API).toContain(voteShape)
      expect(`${SERVER_AUTH}${SERVER_HELPERS}`).toContain(voteShape)
    })
  })
})
