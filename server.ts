// Railway/Node entrypoint: serves the built web app (apps/web/dist) and
// forwards /api/* to the FiMs API (apps/api) — same contract as the Vercel
// catch-all in api/[...path].ts, minus the `...path` rewrite: the real path
// is already in req.url. Host header and raw body are forwarded untouched:
// the wallet signature covers both (see verifyWalletRequest).
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { finished } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

import { neonConfig } from '@neondatabase/serverless'
import { handleRequest } from './apps/api/src/index.ts'
import {
  isValidMeetingFile,
  MEDIA_MAX_BYTES,
  mediaConfig,
  meetingAudioExtension,
  meetingExistsInEnv,
  parseByteRange,
  recordMeetingAudioInEnv,
  verifyMediaGet,
  verifyMediaPut,
} from './apps/api/src/media.ts'
import {
  consumePrivacyRelayQuota,
  privacyRelayBodyValid,
  privacyRelayRoute,
  relayPrivacyRequest,
} from './apps/api/src/privacy-relay.ts'

// Long-running process: bound every neon() HTTP query so a silently-dead
// socket degrades to the rate-limiter's memory fallback instead of hanging
// the request. Pool (WebSocket) transactions are not covered by this.
neonConfig.fetchFunction = (url: string | URL | Request, init?: RequestInit) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(20_000) })

const DIST = fileURLToPath(new URL('./apps/web/dist/', import.meta.url))

// Same baseline headers as vercel.json — applied to static assets; API
// responses keep their own (set afterwards, they win on conflict).
const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' https: wss:; media-src 'self'; font-src 'self' data:; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests",
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy':
    'accelerometer=(), camera=(self), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
}

const MIME: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return chunks.length ? Buffer.concat(chunks) : undefined
}

async function servePrivacyRelay(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  const parsed = new URL(req.url ?? '/', 'http://localhost')
  const route = privacyRelayRoute(pathname, parsed.search)
  if (!route || route.method !== req.method) return false
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
  const ip = headerValue(req.headers['x-forwarded-for'])?.split(',')[0]?.trim() ?? 'unknown'
  if (!consumePrivacyRelayQuota(ip)) {
    jsonResponse(res, 429, { error: 'privacy relay quota exceeded — retry in a few minutes' })
    return true
  }
  const body = (await readBody(req)) ?? Buffer.alloc(0)
  if (!privacyRelayBodyValid(route, body)) {
    jsonResponse(res, 400, { error: 'unsupported privacy relay payload' })
    return true
  }
  try {
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      headers.set(name, Array.isArray(value) ? value.join(', ') : value)
    }
    const response = await relayPrivacyRequest(route, new Request('http://localhost', { headers }), body)
    res.statusCode = response.status
    response.headers.forEach((value, name) => {
      res.setHeader(name, value)
    })
    res.end(Buffer.from(await response.arrayBuffer()))
  } catch {
    jsonResponse(res, 503, { error: 'privacy relay unavailable' })
  }
  return true
}

async function serveApi(req: IncomingMessage, res: ServerResponse, pathname: string) {
  const proto = headerValue(req.headers['x-forwarded-proto']) ?? 'https'
  const host = headerValue(req.headers['x-forwarded-host']) ?? headerValue(req.headers.host) ?? 'localhost'
  // strip the /api mount prefix — app routes live at /fims/*, /auth/*, …
  const url = new URL(
    `${proto}://${host}${pathname.replace(/^\/api/, '') || '/'}${new URL(req.url ?? '/', 'http://x').search}`,
  )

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
  const response = await handleRequest(request, process.env)

  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
  res.statusCode = response.status
  response.headers.forEach((value, name) => {
    res.setHeader(name, value)
  })
  res.end(Buffer.from(await response.arrayBuffer()))
}

async function serveStatic(pathname: string, method: string, res: ServerResponse) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
  const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '')
  const file = join(DIST, rel)
  if (!file.startsWith(DIST)) {
    res.statusCode = 403
    res.end()
    return
  }
  try {
    const data = await readFile(file)
    res.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream')
    res.setHeader('cache-control', file.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
    res.end(data)
  } catch {
    // SPA fallback: client-side routes get index.html
    if (method === 'GET' && !extname(pathname)) {
      try {
        const html = await readFile(join(DIST, 'index.html'))
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.setHeader('cache-control', 'no-cache')
        res.end(html)
        return
      } catch {
        /* dist missing */
      }
    }
    res.statusCode = 404
    res.end('not found')
  }
}

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
}

function jsonResponse(res: ServerResponse, status: number, body: unknown) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

function mediaUnavailable(res: ServerResponse): boolean {
  if (mediaConfig()) return false
  jsonResponse(res, 503, { error: 'media storage not configured' })
  return true
}

function meetingMediaPath(file: string): string | null {
  const config = mediaConfig()
  if (!config?.dir || !isValidMeetingFile(file)) return null
  return join(config.dir, file)
}

async function serveMeetingMedia(req: IncomingMessage, res: ServerResponse, pathname: string) {
  if (mediaUnavailable(res)) return
  const config = mediaConfig()
  if (!config?.dir) return
  const file = decodeURIComponent(pathname.slice('/media/meetings/'.length))
  if (!isValidMeetingFile(file)) return jsonResponse(res, 404, { error: 'not found' })
  const url = new URL(req.url ?? '/', 'http://localhost')
  const exp = Number(url.searchParams.get('exp'))
  const sig = url.searchParams.get('sig') ?? ''
  if (!verifyMediaGet(config.secret, file, exp, sig))
    return jsonResponse(res, 403, { error: 'invalid media signature' })
  const path = meetingMediaPath(file)
  if (!path) return jsonResponse(res, 404, { error: 'not found' })
  try {
    const info = await stat(path)
    if (!info.isFile()) return jsonResponse(res, 404, { error: 'not found' })
    const size = info.size
    const range = req.method === 'HEAD' ? undefined : parseByteRange(headerValue(req.headers.range), size)
    const partial = range !== undefined && range !== null
    const start = partial ? range.start : 0
    const end = partial ? range.end : size - 1

    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
    res.setHeader('accept-ranges', 'bytes')
    res.setHeader('cache-control', 'private, max-age=3600')
    res.setHeader('content-type', AUDIO_MIME_BY_EXT[extname(file)] ?? 'application/octet-stream')
    if (range === null) {
      res.statusCode = 416
      res.setHeader('content-range', `bytes */${size}`)
      res.end()
      return
    }
    res.statusCode = partial ? 206 : 200
    if (partial) res.setHeader('content-range', `bytes ${start}-${end}/${size}`)
    res.setHeader('content-length', end - start + 1)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    createReadStream(path, { end, start })
      .on('error', () => {
        if (!res.headersSent) res.statusCode = 500
        res.end()
      })
      .pipe(res)
  } catch {
    jsonResponse(res, 404, { error: 'not found' })
  }
}

async function receiveMeetingUpload(req: IncomingMessage, res: ServerResponse, meetingId: number) {
  if (mediaUnavailable(res)) return
  const config = mediaConfig()
  if (!config) return
  if (!config.dir) return jsonResponse(res, 503, { error: 'media storage not configured' })
  if (!Number.isSafeInteger(meetingId) || meetingId < 1) return jsonResponse(res, 404, { error: 'not found' })
  const url = new URL(req.url ?? '/', 'http://localhost')
  const mime = url.searchParams.get('mime') ?? ''
  const ext = meetingAudioExtension(mime)
  const exp = Number(url.searchParams.get('exp'))
  const sig = url.searchParams.get('sig') ?? ''
  if (!ext) return jsonResponse(res, 400, { error: 'unsupported audio mime type' })
  if (!verifyMediaPut(config.secret, meetingId, mime, exp, sig)) {
    return jsonResponse(res, 403, { error: 'invalid upload signature' })
  }
  const exists = await meetingExistsInEnv(meetingId).catch(() => null)
  if (exists === null) return jsonResponse(res, 503, { error: 'database not configured' })
  if (!exists) return jsonResponse(res, 404, { error: 'meeting not found' })

  await mkdir(config.dir, { recursive: true })
  const temporary = join(config.dir, `.upload-${randomBytes(8).toString('hex')}.tmp`)
  const output = createWriteStream(temporary, { flags: 'wx' })
  // A write failure (ENOSPC on a full volume, EIO...) fires the stream 'error'
  // event asynchronously — outside any drain/close listener window it is an
  // uncaught exception and crashes the whole service. `finished` captures it
  // from the start so the upload fails with a clean response instead.
  const outputDone = finished(output).then(
    () => null,
    (error) => error as NodeJS.ErrnoException,
  )
  const hash = createHash('sha256')
  let bytes = 0
  let tooLarge = false
  try {
    for await (const chunk of req) {
      const buffer = chunk as Buffer
      bytes += buffer.length
      if (bytes > MEDIA_MAX_BYTES) {
        tooLarge = true
        break
      }
      hash.update(buffer)
      if (!output.write(buffer)) {
        await new Promise<void>((resolve) => {
          output.once('drain', resolve)
        })
      }
    }
    output.end()
    const writeFailure = await outputDone
    if (writeFailure) {
      await unlink(temporary).catch(() => {})
      console.error('[media upload] write failed:', writeFailure.message)
      const status = writeFailure.code === 'ENOSPC' ? 507 : 500
      return jsonResponse(res, status, { error: 'audio storage write failed' })
    }
    if (tooLarge) {
      await unlink(temporary).catch(() => {})
      return jsonResponse(res, 413, { error: 'audio file exceeds 300 MB' })
    }
    const finalFile = `meeting-${meetingId}-${randomBytes(8).toString('hex')}${ext}`
    await rename(temporary, join(config.dir, finalFile))
    const sha256 = hash.digest('hex')
    const recorded = await recordMeetingAudioInEnv(meetingId, { bytes, file: finalFile, mime, sha256 })
    if (!recorded) {
      await unlink(join(config.dir, finalFile)).catch(() => {})
      return jsonResponse(res, 404, { error: 'meeting not found' })
    }
    jsonResponse(res, 200, { bytes, sha256 })
  } catch (error) {
    output.destroy()
    await unlink(temporary).catch(() => {})
    console.error('[media upload] failed:', error)
    if (!res.headersSent) jsonResponse(res, 500, { error: 'upload failed' })
    else res.end()
  }
}

const port = Number(process.env['PORT']) || 3000
createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (url.pathname.startsWith('/media/meetings/') && (req.method === 'GET' || req.method === 'HEAD'))
    return void serveMeetingMedia(req, res, url.pathname).catch((e) => {
      console.error('[media] failed:', e)
      if (!res.headersSent) jsonResponse(res, 500, { error: 'internal error' })
      else res.end()
    })
  const uploadMatch = /^\/media\/upload\/(\d+)$/.exec(url.pathname)
  if (uploadMatch && req.method === 'PUT')
    return void receiveMeetingUpload(req, res, Number(uploadMatch[1])).catch((e) => {
      console.error('[media upload] failed:', e)
      if (!res.headersSent) jsonResponse(res, 500, { error: 'internal error' })
      else res.end()
    })
  if (url.pathname.startsWith('/api/fims/privacy/devnet/'))
    return void servePrivacyRelay(req, res, url.pathname)
      .then((handled) => {
        if (!handled) jsonResponse(res, 404, { error: 'not found' })
      })
      .catch((e) => {
        console.error('[privacy relay] failed:', e)
        if (!res.headersSent) jsonResponse(res, 500, { error: 'internal error' })
        else res.end()
      })
  if (url.pathname.startsWith('/api/'))
    return void serveApi(req, res, url.pathname).catch((e) => {
      console.error('[api] failed:', e)
      if (!res.headersSent) {
        res.statusCode = 500
        res.end(JSON.stringify({ error: 'internal error' }))
      } else res.end()
    })
  void serveStatic(url.pathname, req.method ?? 'GET', res)
}).listen(port, '0.0.0.0', () => {
  console.log(
    `fims-wallet-v3 listening on :${port} (dist: ${existsSync(DIST) ? 'ok' : 'MISSING — run apps/web build'})`,
  )
})
