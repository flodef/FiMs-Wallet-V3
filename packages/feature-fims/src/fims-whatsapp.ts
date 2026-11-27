// cspell:ignore pièce jointe fichier PTT
// WhatsApp export parser. Exports are plain text but differ between iOS and
// Android, use invisible bidi/narrow-space characters, and wrap long messages
// onto timestamp-less continuation lines.
export interface WhatsAppAudioAttachment {
  author: string
  date: string
  filename: string
  notes: string
  timestamp: number
}

interface ParsedMessage {
  author: string
  body: string
  date: string
  isSystem: boolean
  timestamp: number
}

const AUDIO_RE = /\.(aac|m4a|mp3|ogg|opus|wav|webm)$/i
const ATTACHMENT_RE = /\.(aac|m4a|mp3|mp4|ogg|opus|wav|webm|jpg|jpeg|png|webp|pdf|vcf)$/i

function cleanInvisible(value: string): string {
  return value.replace(/[\u200e\u200f\u202a-\u202e\u202f]/g, '')
}

function dateParts(date: string): { day: number; month: number; year: number } | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(date)
  if (!match) return null
  const day = Number(match[1])
  const month = Number(match[2])
  const rawYear = Number(match[3])
  const year = rawYear < 100 ? 2000 + rawYear : rawYear
  if (day < 1 || day > 31 || month < 1 || month > 12) return null
  return { day, month, year }
}

function isoDate(parts: { day: number; month: number; year: number }): string {
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`
}

function parseStart(line: string): (Omit<ParsedMessage, 'body'> & { body: string }) | null {
  const cleaned = cleanInvisible(line).trim()
  const ios = /^\[(\d{1,2}\/\d{1,2}\/\d{2,4}),\s+(\d{1,2}:\d{2}:\d{2})\]\s+([^:]+):\s?(.*)$/.exec(cleaned)
  const android = /^(\d{1,2}\/\d{1,2}\/\d{2,4})\s+(\d{1,2}:\d{2})(?::\d{2})?\s+-\s+(.*)$/.exec(cleaned)
  if (ios) {
    const parts = dateParts(ios[1] ?? '')
    if (!parts) return null
    return {
      author: (ios[3] ?? '').trim(),
      body: ios[4] ?? '',
      date: isoDate(parts),
      isSystem: false,
      timestamp: Date.parse(`${isoDate(parts)}T${ios[2] ?? '00:00:00'}`),
    }
  }
  if (!android) return null
  const parts = dateParts(android[1] ?? '')
  if (!parts) return null
  const rest = android[3] ?? ''
  const colon = rest.indexOf(':')
  const system = colon < 0
  return {
    author: system ? '' : rest.slice(0, colon).trim(),
    body: system ? rest : rest.slice(colon + 1).trimStart(),
    date: isoDate(parts),
    isSystem: system,
    timestamp: Date.parse(`${isoDate(parts)}T${android[2] ?? '00:00'}:00`),
  }
}

function attachmentFilename(body: string): string | null {
  const cleaned = cleanInvisible(body).trim()
  const bracket = /^<(?:attached|pièce jointe)\s*:\s*([^>]+)>$/i.exec(cleaned)
  if (bracket?.[1]) return bracket[1].trim()
  const suffix = /^(.+?)\s+\((?:fichier joint|file attached)\)$/i.exec(cleaned)
  return suffix?.[1] ? suffix[1].trim() : null
}

function parseMessages(text: string): ParsedMessage[] {
  const messages: (ParsedMessage & { body: string })[] = []
  for (const rawLine of text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    const started = parseStart(rawLine)
    if (started) {
      messages.push(started)
    } else if (messages.length && rawLine.trim()) {
      const current = messages[messages.length - 1]
      if (current) current.body += `\n${cleanInvisible(rawLine)}`
    }
  }
  return messages
}

// Audio attachments carry meeting candidates. Notes are only a proposal: all
// human text messages from the same calendar day, chronological and prefixed
// by author; imported media/system lines are deliberately excluded.
export function parseWhatsAppExport(text: string): WhatsAppAudioAttachment[] {
  const messages = parseMessages(text)
  const byDay = new Map<string, string[]>()
  for (const message of messages) {
    if (message.isSystem) continue
    const attachment = attachmentFilename(message.body)
    if (attachment && ATTACHMENT_RE.test(attachment)) continue
    const body = cleanInvisible(message.body).trim()
    if (!body) continue
    const lines = byDay.get(message.date) ?? []
    lines.push(`${message.author}: ${body}`)
    byDay.set(message.date, lines)
  }
  return messages
    .map((message) => ({ attachment: attachmentFilename(message.body), message }))
    .filter(
      (entry): entry is { attachment: string; message: ParsedMessage } =>
        !entry.message.isSystem && entry.attachment !== null && AUDIO_RE.test(entry.attachment),
    )
    .map(({ attachment, message }) => ({
      author: message.author,
      date: message.date,
      filename: attachment,
      notes: (byDay.get(message.date) ?? []).join('\n'),
      timestamp: message.timestamp,
    }))
    .sort((a, b) => a.timestamp - b.timestamp)
}
