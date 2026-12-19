// cspell:ignore Réunion
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex } from '@noble/hashes/utils'
import type { Account } from '@workspace/db/account/account'
import { useIsAdmin } from '@workspace/db-react/use-is-admin'
import { useTranslation } from '@workspace/i18n'
import { Button } from '@workspace/ui/components/button'
import { Checkbox } from '@workspace/ui/components/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@workspace/ui/components/dialog'
import { Input } from '@workspace/ui/components/input'
import { Label } from '@workspace/ui/components/label'
import { Textarea } from '@workspace/ui/components/textarea'
import { UiCard } from '@workspace/ui/components/ui-card'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { UiLoader } from '@workspace/ui/components/ui-loader'
import { toastError } from '@workspace/ui/lib/toast-error'
import { toastSuccess } from '@workspace/ui/lib/toast-success'
import { useMemo, useState } from 'react'
import {
  useFimsEndpoint,
  useFimsMeetingCreate,
  useFimsMeetingDelete,
  useFimsMeetings,
  useFimsMeetingUpdate,
  useFimsMeetingUploadComplete,
  useFimsMeetingUploadUrl,
} from './data-access/use-fims.tsx'
import type { FimsMeeting } from './fims-api.ts'
import { parseWhatsAppExport, type WhatsAppAudioAttachment } from './fims-whatsapp.ts'

function quarterLabel(date: string, quarterPrefix: string): string {
  const month = Number(date.slice(5, 7))
  return `${quarterPrefix}${Math.ceil(month / 3)} ${date.slice(0, 4)}`
}

function formatDuration(seconds: null | number): string {
  if (seconds == null) return ''
  const total = Math.round(seconds)
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return minutes >= 60
    ? `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')}`
    : `${minutes}:${String(rest).padStart(2, '0')}`
}

function audioMimeForFile(file: File): string | null {
  const type = file.type.toLowerCase()
  if (['audio/aac', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/x-m4a'].includes(type)) {
    return type
  }
  const extension = file.name.toLowerCase().split('.').pop()
  return (
    {
      aac: 'audio/mp4',
      m4a: 'audio/mp4',
      mp3: 'audio/mpeg',
      ogg: 'audio/ogg',
      opus: 'audio/ogg',
      wav: 'audio/wav',
      webm: 'audio/webm',
    }[extension ?? ''] ?? null
  )
}

function readAudioDuration(file: File): Promise<null | number> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file)
    const audio = new Audio()
    const done = (value: null | number) => {
      URL.revokeObjectURL(objectUrl)
      resolve(value)
    }
    audio.preload = 'metadata'
    audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) ? Math.round(audio.duration) : null)
    audio.onerror = () => done(null)
    audio.src = objectUrl
  })
}

function putFile(uploadUrl: string, file: File, onProgress: (ratio: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', uploadUrl)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total)
    }
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`upload failed (${xhr.status})`))
    xhr.onerror = () => reject(new Error('upload failed'))
    xhr.send(file)
  })
}

// Incremental sha256 — a voice-compressed hour of audio is ~20 MB but the cap
// is 300 MB, too much for a one-shot crypto.subtle digest. Streamed in chunks.
async function hashFileSha256(file: File): Promise<string> {
  const hash = sha256.create()
  const reader = file.stream().getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    hash.update(value)
  }
  return bytesToHex(hash.digest())
}

function useMeetingAudioUpload(account: Account) {
  const apiEndpoint = useFimsEndpoint()
  const uploadUrl = useFimsMeetingUploadUrl(account)
  const uploadComplete = useFimsMeetingUploadComplete(account)
  const update = useFimsMeetingUpdate(account)
  return async (meetingId: number, file: File, onProgress: (ratio: number) => void) => {
    const mime = audioMimeForFile(file)
    if (!mime) throw new Error('unsupported audio type')
    const signed = await uploadUrl.mutateAsync({ bytes: file.size, id: meetingId, mime })
    // The signed URL is absolute (Supabase): the bytes never transit through
    // the API — serverless functions could not stream them anyway.
    const absolute = new URL(signed.uploadUrl, new URL(apiEndpoint).origin).toString()
    const digest = await hashFileSha256(file)
    await putFile(absolute, file, onProgress)
    await uploadComplete.mutateAsync({ bytes: file.size, file: signed.file, id: meetingId, mime, sha256: digest })
    const durationSec = await readAudioDuration(file)
    if (durationSec != null) await update.mutateAsync({ durationSec, id: meetingId })
  }
}

export function FimsFeatureMeetings({ account }: { account: Account }) {
  const { i18n, t } = useTranslation('fims')
  const meetings = useFimsMeetings(account)
  const isAdmin = useIsAdmin()
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<FimsMeeting | 'new' | null>(null)
  const [importing, setImporting] = useState(false)

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return (meetings.data ?? []).filter(
      (meeting) =>
        !needle || meeting.title.toLowerCase().includes(needle) || meeting.notes.toLowerCase().includes(needle),
    )
  }, [meetings.data, search])
  const years = useMemo(() => {
    const grouped = new Map<string, FimsMeeting[]>()
    for (const meeting of filtered) {
      const year = meeting.date.slice(0, 4)
      grouped.set(year, [...(grouped.get(year) ?? []), meeting])
    }
    return [...grouped.entries()].sort(([a], [b]) => b.localeCompare(a))
  }, [filtered])

  return (
    <div className="space-y-4">
      <UiCard
        action={
          isAdmin ? (
            <div className="flex gap-2">
              <Button onClick={() => setImporting(true)} size="sm" variant="outline">
                <UiIcon className="size-4" icon="import" /> {t(($) => $.meetingsImport)}
              </Button>
              <Button onClick={() => setEditing('new')} size="sm">
                <UiIcon className="size-4" icon="add" /> {t(($) => $.meetingsCreate)}
              </Button>
            </div>
          ) : undefined
        }
        title={t(($) => $.meetingsTitle)}
      >
        <div className="relative">
          <UiIcon className="absolute top-2.5 left-3 size-4 text-muted-foreground" icon="search" />
          <Input
            className="pl-9"
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t(($) => $.meetingsSearch)}
            value={search}
          />
        </div>
      </UiCard>

      {meetings.isLoading ? (
        <UiLoader />
      ) : years.length === 0 ? (
        <UiCard title={t(($) => $.meetingsTitle)}>
          <p className="text-muted-foreground text-sm">{t(($) => $.meetingsEmpty)}</p>
        </UiCard>
      ) : (
        years.map(([year, rows]) => (
          <section className="space-y-3" key={year}>
            <h2 className="font-semibold text-lg">{year}</h2>
            {rows.map((meeting) => (
              <MeetingCard
                account={account}
                isAdmin={isAdmin}
                key={meeting.id}
                language={i18n.language}
                meeting={meeting}
                onEdit={() => setEditing(meeting)}
                refetch={() => void meetings.refetch()}
              />
            ))}
          </section>
        ))
      )}

      <MeetingEditor account={account} meeting={editing} onClose={() => setEditing(null)} />
      {isAdmin ? <WhatsAppImport account={account} onClose={() => setImporting(false)} open={importing} /> : null}
    </div>
  )
}

function MeetingCard({
  account,
  isAdmin,
  language,
  meeting,
  onEdit,
  refetch,
}: {
  account: Account
  isAdmin: boolean
  language: string
  meeting: FimsMeeting
  onEdit: () => void
  refetch: () => void
}) {
  const { t } = useTranslation('fims')
  const remove = useFimsMeetingDelete(account)
  const uploadAudio = useMeetingAudioUpload(account)
  const [expanded, setExpanded] = useState(false)
  const [progress, setProgress] = useState<null | number>(null)
  const longNotes = meeting.notes.length > 280 || meeting.notes.split('\n').length > 4
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'long' }).format(new Date(`${meeting.date}T00:00:00`))

  const handleFile = async (file: File | undefined) => {
    if (!file) return
    try {
      setProgress(0)
      await uploadAudio(meeting.id, file, setProgress)
      toastSuccess(t(($) => $.meetingsUploadDone))
    } catch (error) {
      toastError(error)
    } finally {
      setProgress(null)
    }
  }

  return (
    <UiCard
      action={
        isAdmin ? (
          <div className="flex items-center gap-1">
            <label className="cursor-pointer rounded-md px-2 py-1 hover:bg-muted" title={t(($) => $.meetingsUpload)}>
              <UiIcon className="size-4" icon="upload" />
              <input
                accept="audio/*,.opus,.ogg,.m4a,.mp3,.aac,.wav,.webm"
                className="hidden"
                onChange={(event) => {
                  void handleFile(event.target.files?.[0])
                  event.target.value = ''
                }}
                type="file"
              />
            </label>
            <Button onClick={onEdit} size="icon" variant="ghost">
              <UiIcon className="size-4" icon="edit" />
            </Button>
            <Button
              onClick={() => {
                if (window.confirm(t(($) => $.meetingsDeleteConfirm))) {
                  remove.mutate(meeting.id, {
                    onError: toastError,
                    onSuccess: () => toastSuccess(t(($) => $.meetingsDeleted)),
                  })
                }
              }}
              size="icon"
              variant="ghost"
            >
              <UiIcon className="size-4" icon="delete" />
            </Button>
          </div>
        ) : undefined
      }
      title={
        <span>
          <span className="mr-2 text-primary">
            {quarterLabel(
              meeting.date,
              t(($) => $.meetingsQuarter),
            )}
          </span>
          {meeting.title}
        </span>
      }
    >
      <div className="space-y-3">
        <p className="text-muted-foreground text-sm">
          {date}
          {meeting.durationSec != null ? ` · ${formatDuration(meeting.durationSec)}` : ''}
        </p>
        {progress != null ? (
          <div className="space-y-1">
            <div className="h-2 overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary transition-all" style={{ width: `${Math.round(progress * 100)}%` }} />
            </div>
            <p className="text-muted-foreground text-xs">{Math.round(progress * 100)}%</p>
          </div>
        ) : null}
        {meeting.audioUrl ? (
          // biome-ignore lint/a11y/useMediaCaption: meeting recordings have no transcription yet; notes are provided alongside the audio.
          <audio className="w-full" controls onError={refetch} preload="none" src={meeting.audioUrl} />
        ) : (
          <p className="text-muted-foreground text-sm">{t(($) => $.meetingsNoAudio)}</p>
        )}
        {meeting.notes ? (
          <div>
            <p className={`whitespace-pre-wrap text-sm ${longNotes && !expanded ? 'line-clamp-4' : ''}`}>
              {meeting.notes}
            </p>
            {longNotes ? (
              <button
                className="mt-1 text-primary text-xs underline"
                onClick={() => setExpanded(!expanded)}
                type="button"
              >
                {expanded ? t(($) => $.meetingsNotesLess) : t(($) => $.meetingsNotesMore)}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </UiCard>
  )
}

function MeetingEditor({
  account,
  meeting,
  onClose,
}: {
  account: Account
  meeting: FimsMeeting | 'new' | null
  onClose: () => void
}) {
  const { t } = useTranslation('fims')
  const create = useFimsMeetingCreate(account)
  const update = useFimsMeetingUpdate(account)
  const current = meeting === 'new' ? null : meeting
  const [date, setDate] = useState('')
  const [title, setTitle] = useState('')
  const [notes, setNotes] = useState('')
  const [initializedFor, setInitializedFor] = useState<FimsMeeting | 'new' | null>(null)

  if (meeting && initializedFor !== meeting) {
    setInitializedFor(meeting)
    setDate(current?.date ?? new Date().toISOString().slice(0, 10))
    setTitle(current?.title ?? '')
    setNotes(current?.notes ?? '')
  }

  const save = async () => {
    try {
      if (current) await update.mutateAsync({ date, id: current.id, notes, title })
      else await create.mutateAsync({ date, notes, title })
      toastSuccess(t(($) => $.meetingsSaved))
      onClose()
    } catch (error) {
      toastError(error)
    }
  }

  return (
    <Dialog onOpenChange={(open) => !open && onClose()} open={meeting != null}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{current ? t(($) => $.meetingsEdit) : t(($) => $.meetingsCreate)}</DialogTitle>
          <DialogDescription>{t(($) => $.meetingsEditorDescription)}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label>{t(($) => $.meetingsDate)}</Label>
            <Input onChange={(event) => setDate(event.target.value)} type="date" value={date} />
          </div>
          <div className="space-y-1">
            <Label>{t(($) => $.meetingsName)}</Label>
            <Input onChange={(event) => setTitle(event.target.value)} value={title} />
          </div>
          <div className="space-y-1">
            <Label>{t(($) => $.meetingsNotes)}</Label>
            <Textarea onChange={(event) => setNotes(event.target.value)} rows={8} value={notes} />
          </div>
          <Button
            className="w-full"
            disabled={!date || !title || create.isPending || update.isPending}
            onClick={() => void save()}
          >
            {t(($) => $.meetingsSave)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

type ImportItem = WhatsAppAudioAttachment & {
  checked: boolean
  file: File | null
  progress?: number
  status: 'done' | 'error' | 'importing' | 'missing' | 'pending'
  title: string
}

function WhatsAppImport({ account, onClose, open }: { account: Account; onClose: () => void; open: boolean }) {
  const { t } = useTranslation('fims')
  const create = useFimsMeetingCreate(account)
  const uploadAudio = useMeetingAudioUpload(account)
  const [items, setItems] = useState<ImportItem[]>([])
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')

  const patchItem = (filename: string, patch: Partial<ImportItem>) =>
    setItems((rows) => rows.map((item) => (item.filename === filename ? { ...item, ...patch } : item)))

  const loadFiles = async (files: FileList | null) => {
    if (!files?.length) return
    setError('')
    const list = [...files]
    const chat = list.find((file) => file.name.toLowerCase().endsWith('.txt'))
    if (!chat) {
      setError(t(($) => $.meetingsImportNoChat))
      return
    }
    const parsed = parseWhatsAppExport(await chat.text())
    setItems(
      parsed.map((item) => {
        const file = list.find((candidate) => candidate.name.toLowerCase() === item.filename.toLowerCase())
        const month = Number(item.date.slice(5, 7))
        return {
          ...item,
          checked: !!file,
          file: file ?? null,
          status: file ? 'pending' : 'missing',
          title: `Réunion FiMs T${Math.ceil(month / 3)} ${item.date.slice(0, 4)}`,
        }
      }),
    )
  }

  const runImport = async () => {
    setRunning(true)
    for (const item of items) {
      if (!item.checked || !item.file || item.status === 'done') continue
      try {
        patchItem(item.filename, { status: 'importing' })
        const created = await create.mutateAsync({ date: item.date, notes: item.notes, title: item.title })
        await uploadAudio(created.id, item.file, (progress) => patchItem(item.filename, { progress }))
        patchItem(item.filename, { progress: 1, status: 'done' })
      } catch {
        patchItem(item.filename, { status: 'error' })
      }
    }
    setRunning(false)
  }

  return (
    <Dialog onOpenChange={(next) => !next && onClose()} open={open}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t(($) => $.meetingsImportTitle)}</DialogTitle>
          <DialogDescription>{t(($) => $.meetingsImportDescription)}</DialogDescription>
        </DialogHeader>
        <Input
          accept=".txt,audio/*,.opus,.ogg,.m4a,.mp3,.aac,.wav,.webm"
          multiple
          onChange={(event) => void loadFiles(event.target.files)}
          type="file"
        />
        {error ? <p className="text-destructive text-sm">{error}</p> : null}
        <div className="space-y-3">
          {items.map((item) => (
            <div className="space-y-2 rounded-md border p-3" key={item.filename}>
              <div className="flex items-start gap-2">
                <Checkbox
                  checked={item.checked}
                  disabled={!item.file || running}
                  onCheckedChange={(checked) => patchItem(item.filename, { checked: checked === true })}
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-sm">{item.filename}</p>
                  <p className="text-muted-foreground text-xs">{item.date}</p>
                  {!item.file ? <p className="text-destructive text-xs">{t(($) => $.meetingsImportMissing)}</p> : null}
                  {item.status === 'done' ? (
                    <p className="text-green-600 text-xs">{t(($) => $.meetingsImportDone)}</p>
                  ) : null}
                  {item.status === 'error' ? (
                    <p className="text-destructive text-xs">{t(($) => $.meetingsImportError)}</p>
                  ) : null}
                  {item.status === 'importing' ? (
                    <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full bg-primary"
                        style={{ width: `${Math.round((item.progress ?? 0) * 100)}%` }}
                      />
                    </div>
                  ) : null}
                </div>
              </div>
              <Input
                disabled={running}
                onChange={(event) => patchItem(item.filename, { title: event.target.value })}
                value={item.title}
              />
              <Textarea
                disabled={running}
                onChange={(event) => patchItem(item.filename, { notes: event.target.value })}
                rows={4}
                value={item.notes}
              />
            </div>
          ))}
        </div>
        {items.length ? (
          <Button
            className="w-full"
            disabled={running || !items.some((item) => item.checked && item.file)}
            onClick={() => void runImport()}
          >
            {running ? t(($) => $.meetingsImportRunning) : t(($) => $.meetingsImportRun)}
          </Button>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
