// cspell:ignore TSPP offchain
import { ed25519DerivationMessage } from '@heliuslabs/spr/keypair'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertMessageSignable } from '../src/services/sign-guards.ts'

describe('assertMessageSignable privacy derivation guard', () => {
  describe('expected behavior', () => {
    it('should allow an ordinary application message', () => {
      // ARRANGE
      expect.assertions(1)
      const message = new TextEncoder().encode('ordinary application message')

      // ACT
      const result = assertMessageSignable(message)

      // ASSERT
      expect(result).toBeUndefined()
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should reject bare embedded and off-chain-wrapped derivation payloads', () => {
      // ARRANGE
      expect.assertions(3)
      const signer = new Uint8Array(32).fill(7) as never
      const offchain = ed25519DerivationMessage(signer)
      const embedded = new TextEncoder().encode('please sign prefix TSPP/derive/v1 suffix')

      // ACT & ASSERT
      expect(() => assertMessageSignable(new TextEncoder().encode('TSPP/derive/v1'))).toThrow('privacy-key derivation')
      expect(() => assertMessageSignable(offchain)).toThrow('privacy-key derivation')
      expect(() => assertMessageSignable(embedded)).toThrow('privacy-key derivation')
    })
  })
})
