import { describe, expect, it } from 'vitest'
import {
  consumePrivacyRelayQuota,
  privacyRelayBodyValid,
  privacyRelayHeaders,
  privacyRelayRoute,
} from './privacy-relay.js'

describe('privacy-relay', () => {
  describe('expected behavior', () => {
    it('should route the Solana devnet RPC relay', () => {
      // ARRANGE
      expect.assertions(3)

      // ACT
      const result = privacyRelayRoute('/api/fims/privacy/devnet/rpc', '', { HELIUS_RPC_API_KEY: 'server-key' })

      // ASSERT
      expect(result?.method).toBe('POST')
      expect(result?.upstreamUrl).toBe('https://devnet.helius-rpc.com/?api-key=server-key')
      expect(result?.validateJsonRpc).toBe(true)
    })

    it('should route an allowed indexer method', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = privacyRelayRoute('/api/fims/privacy/devnet/spr/indexer/getUserRecords', '', {
        HELIUS_RPC_API_KEY: 'server-key',
      })

      // ASSERT
      expect(result?.upstreamUrl).toBe('https://devnet.helius-rpc.com/v1/spr/getUserRecords?api-key=server-key')
      expect(result?.method).toBe('POST')
    })

    it('should route prover prove status and attestation paths', () => {
      // ARRANGE
      expect.assertions(4)
      const env = { HELIUS_RPC_API_KEY: 'server-key' }

      // ACT
      const result = privacyRelayRoute(
        '/api/fims/privacy/devnet/spr/prover/prove/transfer_2x2/status',
        '?jobId=abc',
        env,
      )
      const result1 = privacyRelayRoute('/api/fims/privacy/devnet/spr/prover/attestation', '', env)

      // ASSERT
      expect(result?.method).toBe('GET')
      expect(result?.upstreamUrl).toContain('/v1/spr/prove/transfer_2x2/status?')
      expect(result?.upstreamUrl).toContain('jobId=abc')
      expect(result1?.method).toBe('GET')
    })

    it('should accept only allowlisted JSON-RPC methods', () => {
      // ARRANGE
      expect.assertions(2)
      const route = privacyRelayRoute('/api/fims/privacy/devnet/rpc', '', { HELIUS_RPC_API_KEY: 'server-key' })
      const body = new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[]}')

      // ACT
      const result = route ? privacyRelayBodyValid(route, body) : false

      // ASSERT
      expect(result).toBe(true)
      expect(consumePrivacyRelayQuota('127.0.0.1')).toBe(true)
    })

    it('should forward TEE encryption headers', () => {
      // ARRANGE
      expect.assertions(2)
      const headers = new Headers({
        'content-type': 'application/octet-stream',
        'spr-tee': 'v1',
        'spr-tee-ciphertext': 'abcd',
      })

      // ACT
      const result = privacyRelayHeaders(headers)

      // ASSERT
      expect(result.get('spr-tee')).toBe('v1')
      expect(result.get('spr-tee-ciphertext')).toBe('abcd')
    })
  })

  describe('unexpected behavior', () => {
    it('should reject non-allowlisted and malformed routes', () => {
      // ARRANGE
      expect.assertions(3)
      const env = { HELIUS_RPC_API_KEY: 'server-key' }

      // ACT
      const result = privacyRelayRoute('/api/fims/privacy/devnet/spr/indexer/getEpochInfo', '', env)
      const result1 = privacyRelayRoute('/api/fims/privacy/devnet/spr/prover/prove/../status', '', env)

      // ASSERT
      expect(result).toBeNull()
      expect(result1).toBeNull()
      expect(privacyRelayRoute('/api/fims/privacy/mainnet/rpc', '', env)).toBeNull()
    })

    it('should reject unsupported JSON-RPC methods', () => {
      // ARRANGE
      expect.assertions(1)
      const route = privacyRelayRoute('/api/fims/privacy/devnet/rpc', '', { HELIUS_RPC_API_KEY: 'server-key' })
      const body = new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"requestAirdrop","params":[]}')

      // ACT
      const result = route ? privacyRelayBodyValid(route, body) : true

      // ASSERT
      expect(result).toBe(false)
    })
  })
})
