import type { AnalyticsStats } from '../src/types'
import { describe, expect, it } from 'vitest'
import { chart, renderStats } from '../src/admin'

const stats: AnalyticsStats = {
  range: '7d',
  from: '2026-11-30T00:00:00.000Z',
  to: '2026-12-06T12:00:00.000Z',
  pageviews: 12,
  visitors: 5,
  visits: 6,
  events: 2,
  series: [
    { at: '2026-12-05T00:00:00.000Z', pageviews: 4, visitors: 2 },
    { at: '2026-12-06T00:00:00.000Z', pageviews: 8, visitors: 3 },
  ],
  pages: [
    { value: '/<script>alert(1)</script>', count: 3 },
  ],
  referrers: [],
  browsers: [],
  systems: [],
  devices: [],
  countries: [],
  eventNames: [],
}

describe('the admin page', () => {
  it('escapes what visitors sent and offers the other ranges', () => {
    const html = renderStats(stats, ['database', 'umami'], '/admin/analytics/')
    expect(html).not.toContain('<script>')
    expect(html).toContain('/&lt;script&gt;')
    expect(html).toContain('href="/admin/analytics/?range=30d"')
    expect(html).toContain('database, umami')
    expect(html).not.toContain('style=')
  })

  it('draws a bar per slot', () => {
    expect(chart(stats.series, false).match(/<rect /g)).toHaveLength(2)
  })
})
