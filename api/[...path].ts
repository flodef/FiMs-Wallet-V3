// Vercel Function: serves the FiMs API (apps/api) under /api/*.
// vercel.json rewrites /api/:path* here (catch-all api routes are not
// supported outside Next.js); the real path arrives in the `...path`
// query param. Host header and raw body are forwarded untouched: the
// wallet signature covers both (see verifyWalletRequest).
import type { IncomingMessage, ServerResponse } from 'node:http'

import app from '../apps/api/src/index.js'
import { maybeRunLazyKeeper } from '../apps/api/src/lazy-keeper.js'
import { serveMeetingMediaRedirect } from '../apps/api/src/media.js'

interface VercelRequest extends IncomingMessage {
  body?: unknown
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  // Vercel parses JSON bodies into req.body when possible; re-serializing
  // keeps key order so the SHA-256 body hash still matches the signed body.
  if (req.method === 'GET' || req.method === 'HEAD') return undefined
  const parsed = (req as VercelRequest).body
  if (parsed !== undefined) {
    if (Buffer.isBuffer(parsed)) return parsed
    return Buffer.from(typeof parsed === 'string' ? parsed : JSON.stringify(parsed))
  }
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return chunks.length ? Buffer.concat(chunks) : undefined
}

export default async function handler(req: VercelRequest, res: ServerResponse): Promise<void> {
  const proto = headerValue(req.headers['x-forwarded-proto']) ?? 'https'
  const host = headerValue(req.headers['x-forwarded-host']) ?? headerValue(req.headers.host) ?? 'localhost'
  const url = new URL(req.url ?? '/', `${proto}://${host}`)

  const path = url.searchParams.get('...path') ?? ''
  url.searchParams.delete('...path')
  url.pathname = `/${path}`

  // Meeting audio never enters the Effect API: bytes must not transit through
  // the function (they are direct Supabase signed-URL flows), so the HMAC
  // verification and the redirect live here, next to the lazy keeper.
  if (url.pathname.startsWith('/media/meetings/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const file = decodeURIComponent(url.pathname.slice('/media/meetings/'.length))
    const result = await serveMeetingMediaRedirect(
      file,
      Number(url.searchParams.get('exp')),
      url.searchParams.get('sig') ?? '',
    )
    res.statusCode = result.status
    if (result.status === 302) {
      res.setHeader('location', result.location)
      res.setHeader('cache-control', 'private, no-store')
    } else {
      res.setHeader('content-type', 'application/json; charset=utf-8')
    }
    res.end(result.status === 302 ? undefined : JSON.stringify({ error: result.error }))
    await maybeRunLazyKeeper(req.method, url.pathname, result.status)
    return
  }

  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  }

  const request = new Request(url, {
    body: await readBody(req),
    headers,
    method: req.method,
  })
  const response = await app.fetch(request, process.env)

  res.statusCode = response.status
  response.headers.forEach((value, name) => {
    res.setHeader(name, value)
  })
  res.end(Buffer.from(await response.arrayBuffer()))

  // Lazy keeper: member activity is what triggers housekeeping — after the
  // response has flushed, so the client never pays the latency. Awaiting it
  // here keeps the serverless invocation alive until the pass finishes
  // (maxDuration 300 in vercel.json covers even a slow chain scan).
  await maybeRunLazyKeeper(req.method ?? 'GET', url.pathname, response.status)
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}
