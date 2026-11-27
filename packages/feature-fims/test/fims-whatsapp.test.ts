// cspell:ignore Décision fichier réunion importante pièce jointe
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseWhatsAppExport } from '../src/fims-whatsapp.ts'

describe('parseWhatsAppExport', () => {
  describe('expected behavior', () => {
    it('should parse an iOS opus attachment and same day notes', () => {
      // ARRANGE
      expect.assertions(5)
      const input =
        '[15/03/2024, 20:31:12] Flo: \u200e<attached: 00000012-AUDIO-2024-03-15-20-31-12.opus>\n[15/03/2024, 20:32:12] Ana: Point budget\nsuite du point\n[15/03/2024, 20:33:12] Flo: Décision tontine'

      // ACT
      const result = parseWhatsAppExport(input)

      // ASSERT
      expect(result).toHaveLength(1)
      expect(result[0]).toMatchObject({
        author: 'Flo',
        date: '2024-03-15',
        filename: '00000012-AUDIO-2024-03-15-20-31-12.opus',
      })
      expect(result[0]?.notes).toContain('Ana: Point budget\nsuite du point')
      expect(result[0]?.notes).toContain('Flo: Décision tontine')
      expect(result[0]?.notes).not.toContain('attached:')
    })

    it('should parse French iOS attachments Android voice notes and CRLF exports', () => {
      // ARRANGE
      expect.assertions(5)
      const input =
        '15/03/24 20:31 - Flo: PTT-20240315-WA0001.opus (fichier joint)\r\n15/03/24 20:32 - Ana: réunion importante\r\n[16/03/2024, 10:00:00] Flo: \u202f<pièce jointe : audio-note.ogg>'

      // ACT
      const result = parseWhatsAppExport(input)

      // ASSERT
      expect(result).toHaveLength(2)
      expect(result[0]).toMatchObject({ date: '2024-03-15', filename: 'PTT-20240315-WA0001.opus' })
      expect(result[0]?.notes).toBe('Ana: réunion importante')
      expect(result[1]).toMatchObject({ date: '2024-03-16', filename: 'audio-note.ogg' })
      expect(result[1]?.notes).toBe('')
    })

    it('should sort audio attachments chronologically and exclude non audio media', () => {
      // ARRANGE
      expect.assertions(3)
      const input =
        '[16/03/2024, 10:00:00] Flo: <attached: b.mp3>\n[15/03/2024, 10:00:00] Flo: <attached: image.jpg>\n[15/03/2024, 09:00:00] Flo: <attached: a.wav>'

      // ACT
      const result = parseWhatsAppExport(input)

      // ASSERT
      expect(result.map((item) => item.filename)).toEqual(['a.wav', 'b.mp3'])
      expect(result[0]?.date).toBe('2024-03-15')
      expect(result).toHaveLength(2)
    })
  })

  describe('unexpected behavior', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('should ignore malformed system and non attachment lines', () => {
      // ARRANGE
      expect.assertions(2)
      const input =
        'not a chat line\n15/03/2024 20:31 - Messages and calls are end-to-end encrypted\n32/03/2024 20:31 - Flo: broken.opus (file attached)'

      // ACT
      const result = parseWhatsAppExport(input)

      // ASSERT
      expect(result).toEqual([])
      expect(result).toHaveLength(0)
    })
  })
})
