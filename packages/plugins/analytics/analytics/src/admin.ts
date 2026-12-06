import type { AdminApi } from '@mavonengine/core/Plugins/types'
import type { Request } from 'express'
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

function card(label: string, value: number): string {
  return `<div class="adm-card"><h2>${escapeHtml(label)}</h2><div class="adm-stat">${value.toLocaleString('en')}</div></div>`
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

/**
 * Pageviews as bars, visitors as a line. SVG with attributes only: the admin panel's Content-Security-Policy blocks
 * style attributes and inline scripts
 */
export function chart(series: AnalyticsStats['series'], hourly: boolean): string {
  const width = 800
  const height = 200
  const pad = 24
  const max = Math.max(1, ...series.map(slot => slot.pageviews))
  const step = (width - pad * 2) / Math.max(1, series.length)
  const y = (value: number) => height - pad - (value / max) * (height - pad * 2)
  const label = (at: string) => hourly
    ? `${at.slice(11, 13)}:00`
    : at.slice(5, 10)

  const bars = series.map((slot, i) => {
    const top = y(slot.pageviews)
    return `<rect x="${(pad + i * step + step * 0.15).toFixed(1)}" y="${top.toFixed(1)}" width="${(step * 0.7).toFixed(1)}" height="${(height - pad - top).toFixed(1)}" fill="currentColor" opacity="0.35"><title>${escapeHtml(label(slot.at))}: ${slot.pageviews} pageviews, ${slot.visitors} visitors</title></rect>`
  }).join('')
  const line = series.map((slot, i) => `${(pad + i * step + step / 2).toFixed(1)},${y(slot.visitors).toFixed(1)}`).join(' ')
  const every = Math.ceil(series.length / 8)
  const ticks = series.map((slot, i) => i % every === 0
    ? `<text x="${(pad + i * step + step / 2).toFixed(1)}" y="${height - 6}" font-size="11" text-anchor="middle" fill="currentColor" opacity="0.7">${escapeHtml(label(slot.at))}</text>`
    : '').join('')

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Pageviews and visitors over time">
  <text x="${pad}" y="14" font-size="11" fill="currentColor" opacity="0.7">${max.toLocaleString('en')}</text>
  <line x1="${pad}" y1="${height - pad}" x2="${width - pad}" y2="${height - pad}" stroke="currentColor" opacity="0.2"/>
  ${bars}
  <polyline points="${line}" fill="none" stroke="currentColor" stroke-width="2"/>
  ${ticks}
</svg>`
}

export function renderStats(stats: AnalyticsStats, providers: string[], pageUrl: string, inMemory = false): string {
  const ranges = (Object.keys(RANGE_LABELS) as StatsRange[]).map(range => range === stats.range
    ? `<a class="adm-button adm-button-primary" aria-current="page">${RANGE_LABELS[range]}</a>`
    : `<a class="adm-button" href="${escapeHtml(`${pageUrl}?range=${range}`)}">${RANGE_LABELS[range]}</a>`).join('')

  const memoryNotice = inMemory
    ? `<p class="adm-notice">Kept in memory: these are gone when the server restarts. Add a database plugin such as <code>@mavonengine/sqlite</code> to keep them here, or a provider such as <code>@mavonengine/umami</code> to keep them with a third party.</p>`
    : ''

  return `<div class="adm-page">
  ${memoryNotice}
  <div class="adm-toolbar">${ranges}<span class="adm-spacer"></span><span class="adm-muted">Sent to: ${escapeHtml(providers.join(', ') || 'none')}</span></div>
  <div class="adm-cards">
    ${card('Visitors', stats.visitors)}
    ${card('Visits', stats.visits)}
    ${card('Pageviews', stats.pageviews)}
    ${card('Events', stats.events)}
  </div>
  <section><h2 class="adm-section-title">Pageviews (bars) and visitors (line)</h2>${chart(stats.series, stats.range === '24h')}</section>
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
export function mountAdminPage(admin: AdminApi, store: () => EventStore | undefined, providers: () => string[]): void {
  const pageUrl = `${admin.url(ADMIN_PAGE)}/`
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
      return {
        html: renderStats(await current.stats(range), providers(), pageUrl, current.kind === 'memory'),
        title: 'Analytics',
      }
    },
  })
}
