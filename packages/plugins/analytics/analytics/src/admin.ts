import type { AdminApi } from '@mavonengine/core/Plugins/types'
import type { Express, Request } from 'express'
import type { EventStore } from './store'
import type { AnalyticsStats, StatsRange, StatsRow } from './types'
import { isRange } from './store'

export const ADMIN_PAGE = 'analytics'

const RANGE_LABELS: Record<StatsRange, string> = {
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** A total that shows only its metric in the chart when clicked, and all of them when clicked again */
function card(label: string, value: number, href: string, selected: boolean): string {
  return `<a class="adm-card analytics-card" href="${escapeHtml(href)}"${selected
    ? ' aria-current="true"'
    : ''}><h2>${escapeHtml(label)}</h2><div class="adm-stat">${value.toLocaleString('en')}</div></a>`
}

function table(title: string, column: string, rows: StatsRow[], countLabel: string): string {
  return `<section>
  <h2 class="adm-section-title">${escapeHtml(title)}</h2>
  ${rows.length
    ? `<div class="adm-table-wrap"><table class="adm-table">
    <thead><tr><th>${escapeHtml(column)}</th><th>${escapeHtml(countLabel)}</th></tr></thead>
    <tbody>${rows.map(row => `<tr><td>${escapeHtml(row.value)}</td><td>${row.count.toLocaleString('en')}</td></tr>`).join('')}</tbody>
  </table></div>`
    : `<p class="adm-muted">Nothing yet.</p>`}
</section>`
}

/** Fixed per series, and told apart by colorblind readers too on the admin panel's background */
const METRICS = {
  visitors: { label: 'Visitors', color: '#e76624' },
  visits: { label: 'Visits', color: '#d28e05' },
  pageviews: { label: 'Pageviews', color: '#338ced' },
  events: { label: 'Events', color: '#e24d8b' },
  players: { label: 'Peak players', color: '#00a888' },
}

export type Metric = keyof typeof METRICS

const METRIC_KEYS = Object.keys(METRICS) as Metric[]
/** What the chart shows until one metric is picked */
const OVERVIEW: Metric[] = ['pageviews', 'visitors', 'players']

export function isMetric(value: unknown): value is Metric {
  return typeof value === 'string' && Object.hasOwn(METRICS, value)
}

/** Shows a slot's label while the pointer is over it, and styles the totals as links. A file, as the admin panel's Content-Security-Policy blocks inline styles */
export const CHART_CSS = `.analytics-tip {
  pointer-events: none;
}

.analytics-slot:hover .analytics-tip {
  visibility: visible;
}

.adm .analytics-card {
  color: inherit;
  text-decoration: none;
}

.adm .analytics-card:hover,
.adm .analytics-card[aria-current] {
  border-color: var(--primary);
}
`

/**
 * Pageviews as bars, visitors and connected players as lines, on one scale, or only `metric`. The legend's names link
 * to `metricUrl()`. Every slot has a label with its numbers
 * that `CHART_CSS` shows on hover. SVG with attributes only: the admin panel's Content-Security-Policy blocks style
 * attributes and inline scripts
 */
export function chart(series: AnalyticsStats['series'], hourly: boolean, metric?: Metric, metricUrl: (metric: Metric) => string = key => `?metric=${key}`): string {
  const shown = (metric
    ? [metric]
    : OVERVIEW).map(key => ({ key, ...METRICS[key] }))
  const shownBars = shown.filter(({ key }) => key === 'pageviews')
  const shownLines = shown.filter(({ key }) => key !== 'pageviews')
  const width = 800
  const height = 240
  const left = 40
  const right = 90
  const top = 34
  const bottom = 24
  const base = height - bottom
  // Even, so the line in the middle is a whole number too
  const highest = Math.max(2, ...series.flatMap(slot => shown.map(({ key }) => slot[key])))
  const max = highest + highest % 2
  const step = (width - left - right) / Math.max(1, series.length)
  const x = (i: number) => left + i * step + step / 2
  const y = (value: number) => base - (value / max) * (base - top)
  const label = (at: string) => hourly
    ? `${at.slice(11, 13)}:00`
    : at.slice(5, 10)
  const text = (at: number, baseline: number, content: string, attributes = '') =>
    `<text x="${at.toFixed(1)}" y="${baseline.toFixed(1)}" font-size="11" fill="currentColor" ${attributes}>${escapeHtml(content)}</text>`

  const legend = shown.map(({ key, label: name, color }, i) => {
    const at = left + i * 110
    const mark = key === 'pageviews'
      ? `<rect x="${at}" y="5" width="10" height="10" rx="2" fill="${color}"/>`
      : `<line x1="${at}" y1="10" x2="${at + 12}" y2="10" stroke="${color}" stroke-width="2"/>`
    return `<a href="${escapeHtml(metricUrl(key))}">${mark}${text(at + 17, 14, name)}</a>`
  }).join('')

  const grid = [0, max / 2, max].map(value =>
    `<line x1="${left}" y1="${y(value).toFixed(1)}" x2="${width - right}" y2="${y(value).toFixed(1)}" stroke="currentColor" opacity="${value
      ? 0.1
      : 0.25}"/>${text(left - 6, y(value) + 4, value.toLocaleString('en'), 'text-anchor="end" opacity="0.7"')}`).join('')

  const bars = shownBars.flatMap(({ key, color }) => series.map((slot, i) => {
    const barTop = y(slot[key])
    return `<rect class="analytics-bar" x="${(x(i) - step * 0.35).toFixed(1)}" y="${barTop.toFixed(1)}" width="${(step * 0.7).toFixed(1)}" height="${(base - barTop).toFixed(1)}" fill="${color}" opacity="0.6"/>`
  })).join('')

  const lines = shownLines.map(({ key, color }) =>
    `<polyline points="${series.map((slot, i) => `${x(i).toFixed(1)},${y(slot[key]).toFixed(1)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`).join('')

  // Each line's name at its end, moved apart where the lines end close together
  const last = series.at(-1)
  const names = last
    ? shownLines.map(({ key, label: name }) => ({ name, at: y(last[key]) + 4 })).sort((a, b) => a.at - b.at)
    : []
  for (let i = names.length - 2; i >= 0; i--)
    names[i].at = Math.min(names[i].at, names[i + 1].at - 13)
  const lineLabels = names.map(({ name, at }) => text(width - right + 4, at, name)).join('')

  const every = Math.ceil(series.length / 8)
  const ticks = series.map((slot, i) => i % every === 0
    ? text(x(i), height - 6, label(slot.at), 'text-anchor="middle" opacity="0.7"')
    : '').join('')

  const tipWidth = 134
  const tipHeight = 24 + shown.length * 16
  const slots = series.map((slot, i) => {
    // Beside the slot, on the side with room
    const tipX = x(i) + 10 + tipWidth > width
      ? x(i) - 10 - tipWidth
      : x(i) + 10
    const rows = shown.map(({ key, label: name, color }, row) => {
      const rowY = top + 32 + row * 16
      return `<rect x="${(tipX + 8).toFixed(1)}" y="${rowY - 8}" width="8" height="8" rx="2" fill="${color}"/>${text(tipX + 21, rowY, name)}${text(tipX + tipWidth - 8, rowY, slot[key].toLocaleString('en'), 'text-anchor="end"')}`
    }).join('')
    const dots = shownLines.map(({ key, color }) =>
      `<circle cx="${x(i).toFixed(1)}" cy="${y(slot[key]).toFixed(1)}" r="4" fill="${color}"/>`).join('')
    return `<g class="analytics-slot">
    <rect x="${(left + i * step).toFixed(1)}" y="${top}" width="${step.toFixed(1)}" height="${base - top}" fill="transparent"/>
    <g class="analytics-tip" visibility="hidden">
      <line x1="${x(i).toFixed(1)}" y1="${top}" x2="${x(i).toFixed(1)}" y2="${base}" stroke="currentColor" opacity="0.4"/>${dots}
      <rect x="${tipX.toFixed(1)}" y="${top}" width="${tipWidth}" height="${tipHeight}" rx="4" fill="#111821" stroke="#243040"/>
      ${text(tipX + 8, top + 15, label(slot.at), 'font-weight="bold"')}${rows}
    </g>
  </g>`
  }).join('')

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="${shown.map(({ label: name }) => name).join(', ')} over time">
  ${legend}
  ${grid}
  ${bars}
  ${lines}
  ${lineLabels}
  ${ticks}
  ${slots}
</svg>`
}

export function renderStats(stats: AnalyticsStats, providers: string[], pageUrl: string, inMemory = false, metric?: Metric): string {
  const url = (range: StatsRange, only?: Metric) => `${pageUrl}?range=${range}${only
    ? `&metric=${only}`
    : ''}`
  // The one that is picked leads back to all of them
  const metricUrl = (key: Metric) => url(stats.range, key === metric
    ? undefined
    : key)
  const ranges = (Object.keys(RANGE_LABELS) as StatsRange[]).map(range => range === stats.range
    ? `<a class="adm-button adm-button-primary" aria-current="page">${RANGE_LABELS[range]}</a>`
    : `<a class="adm-button" href="${escapeHtml(url(range, metric))}">${RANGE_LABELS[range]}</a>`).join('')

  const memoryNotice = inMemory
    ? `<p class="adm-notice">Kept in memory: these are gone when the server restarts. Add a database plugin such as <code>@mavonengine/sqlite</code> to keep them here, or a provider such as <code>@mavonengine/umami</code> to keep them with a third party.</p>`
    : ''

  return `<div class="adm-page">
  ${memoryNotice}
  <div class="adm-toolbar">${ranges}<span class="adm-spacer"></span><span class="adm-muted">Sent to: ${escapeHtml(providers.join(', ') || 'none')}</span></div>
  <div class="adm-cards">
    ${METRIC_KEYS.map(key => card(METRICS[key].label, stats[key], metricUrl(key), key === metric)).join('')}
  </div>
  <section><h2 class="adm-section-title">${metric
    ? `${METRICS[metric].label} · <a href="${escapeHtml(url(stats.range))}">Show all</a>`
    : 'Pageviews, visitors and connected players'}</h2>${chart(stats.series, stats.range === '24h', metric, metricUrl)}</section>
  <div class="adm-sections">
    ${table('Pages', 'Page', stats.pages, 'Views')}
    ${table('Referrers', 'Site', stats.referrers, 'Visitors')}
    ${table('Events', 'Event', stats.eventNames, 'Count')}
    ${table('Countries', 'Country', stats.countries, 'Visitors')}
    ${table('Browsers', 'Browser', stats.browsers, 'Visitors')}
    ${table('Systems', 'System', stats.systems, 'Visitors')}
    ${table('Devices', 'Device', stats.devices, 'Visitors')}
  </div>
  <p class="adm-muted adm-small">Cookieless: visitors are counted with an id that changes every day, so one person on several days counts once per day. No addresses are kept.</p>
</div>`
}

/** The Analytics page of the admin panel, from the plugin's own database */
export function mountAdminPage(app: Express, admin: AdminApi, store: () => EventStore | undefined, providers: () => string[]): void {
  const pageUrl = `${admin.url(ADMIN_PAGE)}/`
  const stylesUrl = admin.url(`${ADMIN_PAGE}/chart.css`)
  // Under the panel's path, so already behind its login
  app.get(stylesUrl, (_req, res) => void res.type('text/css').send(CHART_CSS))
  admin.page({
    path: ADMIN_PAGE,
    label: 'Analytics',
    icon: 'chart',
    order: 30,
    async render(req: Request) {
      const current = store()
      if (!current) {
        return `<div class="adm-page"><p class="adm-notice">Events aren't kept on this server: the <code>store</code> option is off. They go to: ${escapeHtml(providers().join(', ') || 'no provider')}.</p></div>`
      }
      const range = isRange(req.query.range)
        ? req.query.range
        : '7d'
      const metric = isMetric(req.query.metric)
        ? req.query.metric
        : undefined
      return {
        html: renderStats(await current.stats(range), providers(), pageUrl, current.kind === 'memory', metric),
        title: 'Analytics',
        styles: [stylesUrl],
      }
    },
  })
}
