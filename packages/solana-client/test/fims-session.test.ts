import type { MessagePartialSigner } from '@solana/kit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fimsRetrySession, fimsRevokeSession, fimsSessionMessage, fimsSessionToken } from '../src/fims-session.ts'

// The signature round-trip is the part we control mid-flight — the test
// holds mint A's signing open while a revoke + second mint race it.
vi.mock('../src/sign-content.ts', () => ({
  sameBytes: () => true,
  signContentBytes: vi.fn(),
}))

const { signContentBytes } = await import('../src/sign-content.ts')
const sign = vi.mocked(signContentBytes)

const ENDPOINT = 'https://api.example.test'
const signer = { address: 'A'.repeat(44) } as unknown as MessagePartialSigner

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, reject, resolve }
}

describe('fims-session', () => {
  beforeEach(() => {
    sign.mockReset()
    globalThis.localStorage?.clear()
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('expected behavior', () => {
    it('should self-revoke a token minted across a revoke', async () => {
      // ARRANGE — mint A stalls at the signature prompt
      expect.assertions(4)
      const gateA = deferred<{ signature: Uint8Array; signedMessage: Uint8Array }>()
      sign
        .mockReturnValueOnce(gateA.promise)
        .mockResolvedValue({ signature: new Uint8Array(64), signedMessage: new Uint8Array(0) })
      const fetchMock = vi.mocked(fetch)
      fetchMock.mockImplementation(async (_input, init) => {
        if (init?.method === 'DELETE') return new Response(null, { status: 204 })
        return new Response(JSON.stringify({ expiresAt: '2099-01-01', token: 'tok' }), {
          status: 200,
        })
      })

      // ACT — mint A in-flight, revoke bumps the epoch, mint B lands
      const mintA = fimsSessionToken(ENDPOINT, signer)
      await fimsRevokeSession(ENDPOINT, signer.address)
      const mintB = await fimsSessionToken(ENDPOINT, signer)

      // mint A resolves LATE — across the revoke: it must self-revoke
      gateA.resolve({ signature: new Uint8Array(64), signedMessage: new Uint8Array(0) })

      // ASSERT — A throws + self-revokes server-side; B resolves fine
      await expect(mintA).rejects.toThrow('session revoked')
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/fims/session'),
        expect.objectContaining({ method: 'DELETE' }),
      )
      expect(mintB).toBeTruthy()
      expect(fetchMock.mock.calls.filter(([, i]) => i?.method === 'DELETE').length).toBeGreaterThan(0)
    })

    it('should use the non-SIWS v2 challenge format', () => {
      // ARRANGE
      expect.assertions(2)

      // ACT
      const result = fimsSessionMessage('api.example.test', signer.address, 'abc123', '2026-12-15T00:00:00.000Z')

      // ASSERT
      expect(result).toBe(
        `fims-wallet-v3 sign-in
host: api.example.test
address: ${signer.address}
nonce: abc123
issued-at: 2026-12-15T00:00:00.000Z
Signs you in to the FiMs API for 24 hours. This does not authorize transactions.`,
      )
      expect(result).not.toContain('wants you to sign in with your Solana account')
    })

    it('should not prompt the signer again for ten minutes after a failed mint', async () => {
      // ARRANGE
      expect.assertions(8)
      const endpoint = 'https://breaker.example.test'
      sign.mockRejectedValueOnce(new Error('user rejected'))

      // ACT — the first mint fails, then five concurrent token resolutions
      // hit the failure circuit breaker.
      await expect(fimsSessionToken(endpoint, signer)).rejects.toThrow('user rejected')
      const callsAfterFailure = sign.mock.calls.length
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => fimsSessionToken(endpoint, signer)))

      // ASSERT
      expect(callsAfterFailure).toBe(1)
      expect(sign).toHaveBeenCalledTimes(1)
      expect(results.every((result) => result.status === 'rejected')).toBe(true)
      expect((results[0] as PromiseRejectedResult).reason).toMatchObject({ name: 'SessionAuthError' })
      expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ name: 'SessionAuthError' })
      expect((results[2] as PromiseRejectedResult).reason).toMatchObject({ name: 'SessionAuthError' })
      expect((results[3] as PromiseRejectedResult).reason).toMatchObject({ name: 'SessionAuthError' })
    })

    it('should surface the server rejection reason without exposing response noise', async () => {
      // ARRANGE
      expect.assertions(2)
      const endpoint = 'https://server-rejection.example.test'
      sign.mockResolvedValue({ signature: new Uint8Array(64), signedMessage: new Uint8Array(0) })
      vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ reason: 'bad signature' }), { status: 401 }))

      // ACT & ASSERT
      await expect(fimsSessionToken(endpoint, signer)).rejects.toMatchObject({
        message: 'bad signature',
        status: 401,
      })
      expect(sign).toHaveBeenCalledTimes(1)
    })

    it('should prompt exactly once after an explicit session retry', async () => {
      // ARRANGE
      expect.assertions(4)
      const endpoint = 'https://retry.example.test'
      sign.mockRejectedValueOnce(new Error('user rejected'))
      await expect(fimsSessionToken(endpoint, signer)).rejects.toThrow('user rejected')
      sign.mockResolvedValue({ signature: new Uint8Array(64), signedMessage: new Uint8Array(0) })
      vi.mocked(fetch).mockResolvedValue(
        new Response(JSON.stringify({ expiresAt: '2099-01-01', token: 'tok' }), { status: 200 }),
      )

      // ACT
      fimsRetrySession(endpoint, signer.address)
      const result = await fimsSessionToken(endpoint, signer)

      // ASSERT — one rejection consumed one prompt; the retry consumed exactly
      // one more despite the breaker having been active in between.
      expect(result).toBe('tok')
      expect(sign).toHaveBeenCalledTimes(2)
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        expect.stringContaining('/fims/session'),
        expect.objectContaining({ method: 'POST' }),
      )
    })
  })
})
