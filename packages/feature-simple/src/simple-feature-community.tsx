// cspell:ignore sparkline
import { useSetting } from '@workspace/db-react/use-setting'
import {
  useFimsDashboard,
  useFimsHistoric,
  useFimsMeetings,
  useFimsSignIn,
  useFimsTokens,
  useFimsVotes,
} from '@workspace/feature-fims/data-access/use-fims'
import { useFimsCurrency } from '@workspace/feature-fims/data-access/use-fims-currency'
import { FimsApiError } from '@workspace/feature-fims/fims-api'
import { FIMS_AUDIT_URL } from '@workspace/feature-fims/fims-constants'
import { formatDate, formatShortCurrency } from '@workspace/feature-fims/fims-format'
import { FimsUiGauge } from '@workspace/feature-fims/fims-ui-gauge'
import { FimsUiHistoricChart } from '@workspace/feature-fims/fims-ui-historic-chart'
import { useTranslation } from '@workspace/i18n'
import { formatNumber } from '@workspace/i18n/format'
import { Button } from '@workspace/ui/components/button'
import { Skeleton } from '@workspace/ui/components/skeleton'
import { UiDonut } from '@workspace/ui/components/ui-donut'
import { UiIcon } from '@workspace/ui/components/ui-icon'
import { UiSparkline } from '@workspace/ui/components/ui-sparkline'
import { cn } from '@workspace/ui/lib/utils'
import { useMemo, useState } from 'react'
import { SimpleAssetPanel } from './simple-asset-panel.tsx'
import type { SimpleAssetPosition } from './simple-merge-positions.ts'
import { useSimpleAccount } from './simple-shell.tsx'
import { SimpleUiTokenIcon } from './simple-ui-token-icon.tsx'

// v1 dashboard token palette: blue, amber, cyan — FSOL, FiMs, FLiP in the
// sorted-by-value order the bar list uses.
const TOKEN_COLORS = ['#3b82f6', '#f59e0b', '#06b6d4']
const VISUAL_SIZE = 160

function metricOf(metrics: { label: string; ratio: null | number; value: number }[] | undefined, needle: string) {
  return metrics?.find((metric) => metric.label.toLowerCase().includes(needle.toLowerCase()))
}

function formatDurationMinSec(durationSec: number) {
  const minutes = Math.floor(durationSec / 60)
  const seconds = Math.round(durationSec % 60)
  return seconds ? `${minutes}m${String(seconds).padStart(2, '0')}` : `${minutes}min`
}

// v1 dashboard: total value + treasury performance badge + gains bar, then
// the fund-token distribution with the synchronized donut/gauge and bar
// list, the collapsible treasury performance chart, and the v3 additions —
// meetings and votes — below. Everything public loads anonymously;
// meetings and votes are member data and degrade to a sign-in hint.
export function SimpleFeatureCommunity() {
  const account = useSimpleAccount()
  const { t } = useTranslation('simple')
  const { format, currency, rates } = useFimsCurrency()
  const dashboard = useFimsDashboard()
  const tokens = useFimsTokens()
  const historic = useFimsHistoric()
  const meetings = useFimsMeetings(account)
  const votes = useFimsVotes(account)
  const [privacySetting] = useSetting('fimsPrivacyHidden')
  const hidden = privacySetting === 'true'

  const [selected, setSelected] = useState<null | string>(null)
  const [visual, setVisual] = useState<'donut' | 'gauge'>('donut')
  const [panelIndex, setPanelIndex] = useState<null | number>(null)
  const [perfOpen, setPerfOpen] = useState(false)

  const assets = metricOf(dashboard.data, 'assets')
  const investedMetric = metricOf(dashboard.data, 'invested')
  const gainsMetric = metricOf(dashboard.data, 'gains')
  const totalValue = assets?.value ?? 0
  const performance = assets?.ratio != null ? assets.ratio - 1 : null

  // Fund tokens: the three products whose label carries "FiMs", valued by
  // their dashboard row and sorted by value descending — the v1 bar list.
  const fundTokens = useMemo(() => {
    const rows = (tokens.data ?? [])
      .filter((token) => token.label.includes('FiMs'))
      .map((token) => {
        const metric = metricOf(dashboard.data, token.label)
        return { metric, token }
      })
      .filter((row) => row.metric != null && row.metric.value > 0)
      .sort((a, b) => (b.metric?.value ?? 0) - (a.metric?.value ?? 0))
    return rows
  }, [tokens.data, dashboard.data])

  const selectedRow = fundTokens.find((row) => row.token.symbol === selected) ?? null
  const volatilityOf = (symbol: string) =>
    fundTokens.find((row) => row.token.symbol === symbol)?.token.volatility ?? null
  const overallVolatility = useMemo(() => {
    const total = fundTokens.reduce((sum, row) => sum + (row.metric?.value ?? 0), 0)
    if (!total) return null
    let weighted = 0
    let known = 0
    for (const row of fundTokens) {
      if (row.token.volatility == null) continue
      weighted += row.token.volatility * (row.metric?.value ?? 0)
      known += row.metric?.value ?? 0
    }
    return known ? weighted / known : null
  }, [fundTokens])
  const gaugeVolatility = selectedRow ? volatilityOf(selectedRow.token.symbol) : overallVolatility

  // Positions fed to the shared asset panel in infoOnly mode — the fund
  // tokens carry no member holdings here, just the distribution share.
  const panelPositions: SimpleAssetPosition[] = fundTokens.map((row) => ({
    currentValue: row.metric?.value ?? null,
    fund: true,
    icon: null,
    invested: null,
    label: row.token.label,
    mint: row.token.address ?? null,
    pnl: null,
    price: row.token.value ?? null,
    symbol: row.token.symbol,
    units: 0,
    volatility: row.token.volatility ?? null,
  }))

  const money = (value: number) => (hidden ? '•••' : format(value))
  const historicPoints = useMemo(
    () =>
      (historic.data ?? []).map((point) => ({
        date: point.date,
        invested: point.invested,
        total: point.treasury,
      })),
    [historic.data],
  )

  if (dashboard.isLoading || tokens.isLoading) {
    return (
      <div className="flex flex-col gap-4 pt-2">
        <Skeleton className="h-32 w-full rounded-2xl" />
        <Skeleton className="h-44 w-full rounded-2xl" />
        <Skeleton className="h-20 w-full rounded-2xl" />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-5 pt-2 pb-4">
      <h1 className="sr-only">{t(($) => $.navFims)}</h1>

      {/* v1 total value: big number, performance badge, gains bar. */}
      <section className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col">
            <span className="text-muted-foreground text-sm">{t(($) => $.communityTotalValue)}</span>
            <span
              className={cn(
                'font-bold text-3xl tabular-nums tracking-tight',
                (performance ?? 0) >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400',
              )}
            >
              {money(totalValue)}
            </span>
          </div>
          {performance != null ? (
            <span
              className={cn(
                'flex items-center gap-1 rounded-lg border px-2 py-1 font-medium text-sm tabular-nums',
                performance >= 0
                  ? 'border-green-600/40 text-green-600 dark:text-green-400'
                  : 'border-red-600/40 text-red-600 dark:text-red-400',
              )}
              title={t(($) => $.communityPerformanceHint)}
            >
              <UiIcon className="h-3.5 w-3.5" icon={performance >= 0 ? 'arrowUp' : 'arrowDown'} />
              {formatNumber(Math.abs(performance), { maximumFractionDigits: 2, style: 'percent' })}
            </span>
          ) : null}
        </div>
        {investedMetric && gainsMetric ? (
          <div className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between gap-2 text-sm">
              <span className="text-muted-foreground">
                {t(($) => $.accountInvested)} {money(investedMetric.value)}
              </span>
              <span
                className={cn(
                  'tabular-nums',
                  gainsMetric.value >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400',
                )}
              >
                {gainsMetric.value >= 0 ? t(($) => $.accountGains) : t(($) => $.accountLoss)} :{' '}
                {money(gainsMetric.value)}
                {gainsMetric.ratio != null
                  ? ` (${formatNumber(gainsMetric.ratio, { maximumFractionDigits: 2, style: 'percent' })})`
                  : ''}
              </span>
            </div>
            <div className="relative h-2 overflow-hidden rounded-full bg-muted">
              <div
                className={cn(
                  'absolute inset-y-0 left-0 rounded-full transition-all duration-1000',
                  gainsMetric.value >= 0 ? 'bg-green-500' : 'bg-red-500',
                )}
                style={{
                  width: `${Math.min(100, Math.max(2, (Math.abs(gainsMetric.value) / Math.max(investedMetric.value, 1)) * 100))}%`,
                }}
              />
            </div>
          </div>
        ) : null}
      </section>

      {/* Fund token distribution: donut/gauge toggle + synchronized list. */}
      {fundTokens.length ? (
        <section className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-base">{t(($) => $.communityTokensTitle)}</h2>
            <div className="flex overflow-hidden rounded-lg border border-border">
              <button
                aria-label={t(($) => $.accountAllocation)}
                className={cn('px-2 py-1', visual === 'donut' ? 'bg-muted' : 'text-muted-foreground')}
                onClick={() => setVisual('donut')}
                type="button"
              >
                <UiIcon className="h-4 w-4" icon="portfolio" />
              </button>
              <button
                aria-label={t(($) => $.accountRisk)}
                className={cn('px-2 py-1', visual === 'gauge' ? 'bg-muted' : 'text-muted-foreground')}
                onClick={() => setVisual('gauge')}
                type="button"
              >
                <UiIcon className="h-4 w-4" icon="gauge" />
              </button>
            </div>
          </div>

          <div className="mx-auto" style={{ height: VISUAL_SIZE, width: VISUAL_SIZE }}>
            {visual === 'donut' ? (
              <UiDonut
                center={
                  selectedRow?.token.value != null ? (
                    <span className="px-6 text-center font-medium text-sm tabular-nums">
                      {t(($) => $.accountPrice)} : {format(selectedRow.token.value)}
                    </span>
                  ) : null
                }
                key={`donut-${visual}`}
                label={t(($) => $.accountAllocation)}
                onSelect={(key) => setSelected(selected === key ? null : key)}
                selectedKey={selected}
                size={VISUAL_SIZE}
                slices={fundTokens.map((row, index) => ({
                  color: TOKEN_COLORS[index % TOKEN_COLORS.length] ?? '#3b82f6',
                  key: row.token.symbol,
                  value: row.metric?.value ?? 0,
                }))}
              />
            ) : gaugeVolatility !== null ? (
              <FimsUiGauge key={`gauge-${visual}-${selected ?? 'all'}`} value={gaugeVolatility} />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-center text-muted-foreground text-sm">
                {t(($) => $.accountRiskUnknown)}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-1">
            {fundTokens.map((row, index) => {
              const active = selected === row.token.symbol
              const value = row.metric?.value ?? 0
              const share = totalValue > 0 ? value / totalValue : 0
              const maxValue = fundTokens[0]?.metric?.value ?? 1
              const color = TOKEN_COLORS[index % TOKEN_COLORS.length] ?? '#3b82f6'
              return (
                <button
                  className={cn(
                    'flex flex-col gap-1 rounded-xl px-2 py-2 text-left transition-colors hover:bg-muted/60',
                    active ? 'bg-muted' : '',
                  )}
                  key={row.token.symbol}
                  onClick={() => setSelected(active ? null : row.token.symbol)}
                  type="button"
                >
                  <span className="flex items-center gap-2.5">
                    <SimpleUiTokenIcon icon={null} mint={row.token.address ?? null} symbol={row.token.symbol} />
                    <span className="min-w-0 flex-1 truncate font-medium text-sm">{row.token.label}</span>
                    <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                      {formatNumber(share, { maximumFractionDigits: 1, style: 'percent' })}
                    </span>
                    <span className="shrink-0 font-semibold text-sm tabular-nums">{money(value)}</span>
                  </span>
                  {/* v1 BarList: a thin bar in the slice color, sized against
                      the largest row so proportions read at a glance. */}
                  <span className="h-1.5 w-full overflow-hidden rounded-full bg-muted/50">
                    <span
                      className="block h-full rounded-full transition-all duration-700"
                      style={{ backgroundColor: color, width: `${Math.max(2, (value / maxValue) * 100)}%` }}
                    />
                  </span>
                </button>
              )
            })}
          </div>

          <Button
            onClick={() =>
              setPanelIndex(
                fundTokens.findIndex((row) => row.token.symbol === (selected ?? fundTokens[0]?.token.symbol)),
              )
            }
            variant="outline"
          >
            {t(($) => $.assetLearnMore)}
            <UiIcon className="ml-1 h-4 w-4" icon="chevronRight" />
          </Button>
        </section>
      ) : null}

      {/* v1 performances: collapsible, sparkline when folded. */}
      {historicPoints.length > 1 ? (
        <section className="flex flex-col rounded-2xl border border-border bg-card">
          <button
            aria-expanded={perfOpen}
            className="flex items-center gap-2 px-4 py-3 text-left"
            onClick={() => setPerfOpen(!perfOpen)}
            type="button"
          >
            <h2 className="flex-1 font-semibold text-base">{t(($) => $.communityPerfTitle)}</h2>
            {!perfOpen ? (
              <UiSparkline
                color="#d946ef"
                height={28}
                points={historicPoints.map((point) => point.total ?? point.invested)}
              />
            ) : null}
            <UiIcon className={cn('h-4 w-4 transition-transform', perfOpen ? 'rotate-180' : '')} icon="chevronDown" />
          </button>
          {perfOpen ? (
            <div className="px-2 pb-3">
              <FimsUiHistoricChart
                format={(v) => format(v)}
                formatTick={(v) => formatShortCurrency(v, currency, rates)}
                points={historicPoints}
              />
            </div>
          ) : null}
        </section>
      ) : null}

      {/* v3 addition: meetings (member data). */}
      <section className="flex flex-col rounded-2xl border border-border bg-card">
        <h2 className="px-4 pt-3 pb-1 font-semibold text-base">{t(($) => $.communityMeetingsTitle)}</h2>
        {meetings.data?.length ? (
          meetings.data.slice(0, 5).map((meeting) => (
            <div
              className="flex items-center gap-3 border-border border-b px-4 py-2.5 last:border-b-0"
              key={meeting.id}
            >
              <UiIcon className="h-5 w-5 shrink-0 text-muted-foreground" icon="calendar" />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium text-sm">{meeting.title}</span>
                <span className="text-muted-foreground text-xs">
                  {formatDate(meeting.date)}
                  {meeting.durationSec != null ? ` · ${formatDurationMinSec(meeting.durationSec)}` : ''}
                </span>
              </div>
              {meeting.audioUrl ? (
                <a
                  aria-label={t(($) => $.communityMeetingListen)}
                  className="text-muted-foreground transition-colors hover:text-foreground"
                  href={meeting.audioUrl}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <UiIcon className="h-5 w-5" icon="externalLink" />
                </a>
              ) : null}
            </div>
          ))
        ) : (
          <MemberGate
            emptyText={t(($) => $.communityMeetingsEmpty)}
            error={meetings.error}
            pending={meetings.isPending}
          />
        )}
      </section>

      {/* v3 addition: votes (member data, display-first). */}
      <section className="flex flex-col rounded-2xl border border-border bg-card">
        <h2 className="px-4 pt-3 pb-1 font-semibold text-base">{t(($) => $.communityVotesTitle)}</h2>
        {votes.data?.filter((vote) => vote.status !== 'draft').length ? (
          votes.data
            .filter((vote) => vote.status !== 'draft')
            .slice(0, 5)
            .map((vote) => {
              const open = vote.status === 'open'
              return (
                <div className="flex flex-col gap-1 border-border border-b px-4 py-2.5 last:border-b-0" key={vote.id}>
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate font-medium text-sm">{vote.title}</span>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-2 py-0.5 text-xs',
                        open ? 'bg-green-500/15 text-green-600 dark:text-green-400' : 'bg-muted text-muted-foreground',
                      )}
                    >
                      {open ? t(($) => $.communityVoteOpen) : t(($) => $.communityVoteClosed)}
                    </span>
                  </div>
                  {vote.options.length ? (
                    <div className="flex flex-col gap-0.5">
                      {vote.options.slice(0, 3).map((option) => {
                        const share = vote.totalWeight > 0 ? option.weight / vote.totalWeight : 0
                        return (
                          <div className="flex items-center gap-2 text-xs" key={option.id}>
                            <span className="min-w-0 flex-1 truncate text-muted-foreground">{option.label}</span>
                            <span className="text-muted-foreground tabular-nums">
                              {formatNumber(share, { maximumFractionDigits: 0, style: 'percent' })}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              )
            })
        ) : (
          <MemberGate emptyText={t(($) => $.communityVotesEmpty)} error={votes.error} pending={votes.isPending} />
        )}
      </section>

      <footer className="flex flex-col items-center gap-1 border-border border-t pt-3">
        <p className="text-center text-muted-foreground text-xs">{t(($) => $.communityDisclaimer)}</p>
        <a
          className="text-muted-foreground text-xs underline transition-colors hover:text-foreground"
          href={FIMS_AUDIT_URL}
          rel="noopener noreferrer"
          target="_blank"
        >
          {t(($) => $.communityAudit)}
        </a>
      </footer>

      <SimpleAssetPanel
        hidden={hidden}
        index={panelIndex}
        infoOnly
        onClose={() => setPanelIndex(null)}
        onIndexChange={setPanelIndex}
        open={panelIndex !== null}
        positions={panelPositions}
        tokens={tokens.data}
        total={totalValue}
        transactions={{ isError: true }}
      />
    </div>
  )
}

// Member-only sections (meetings, votes): reads never trigger a wallet
// popup, so an anonymous visitor — or a member who never signed in — gets
// the sign-in call to action. One explicit tap mints a session token and
// every FiMs query refetches with it. Non-auth errors mean the data itself
// is unavailable (degraded mode cannot reconstruct votes), a different
// message — pretending a sign-in would fix it would be a lie.
function MemberGate({ emptyText, error, pending }: { emptyText: string; error: Error | null; pending: boolean }) {
  if (pending) {
    return (
      <div className="flex flex-col gap-2 px-4 pt-1 pb-4">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    )
  }
  const account = useSimpleAccount()
  const { t } = useTranslation('simple')
  const signIn = useFimsSignIn(account)
  if (!error) {
    return <p className="px-4 pt-1 pb-4 text-muted-foreground text-sm">{emptyText}</p>
  }
  const isAuth = error instanceof FimsApiError && (error.status === 401 || error.status === 403)
  const canSign = account.type !== 'Watched'
  return (
    <div className="flex flex-col gap-2 px-4 pt-1 pb-4">
      <p className="text-muted-foreground text-sm">
        {isAuth ? t(($) => $.communityMembersOnly) : t(($) => $.communityUnavailable)}
      </p>
      {isAuth && canSign ? (
        <Button className="self-start" disabled={signIn.isPending} onClick={() => signIn.mutate()} variant="outline">
          {signIn.isPending ? t(($) => $.accountSignInPending) : t(($) => $.accountSignInAction)}
        </Button>
      ) : null}
    </div>
  )
}
