import type { AdminApi, AdminPage, AdminPageContent } from '@mavonengine/core/Networking/Server/Admin/types'
import type { AddressInfo } from 'node:net'
import type { AnalyticsStats } from '../src/types'
import express from 'express'
import { describe, expect, it } from 'vitest'
import { chart, mountAdminPage, renderStats } from '../src/admin'
import MemoryStore from '../src/memoryStore'

const stats: AnalyticsStats = {
  range: '7d',
  from: '2026-11-30T00:00:00.000Z',
  to: '2026-12-06T12:00:00.000Z',
  pageviews: 12,
  visitors: 5,
  visits: 6,
  events: 2,
  players: 9,
  series: [
    {
      at: '2026-12-05T00:00:00.000Z',
      pageviews: 4,
      visitors: 2,
      players: 1,
    },
    {
      at: '2026-12-06T00:00:00.000Z',
      pageviews: 8,
      visitors: 3,
      players: 9,
    },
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
    expect(chart(stats.series, false).match(/class="analytics-bar"/g)).toHaveLength(2)
  })

  it('names the lines and labels every slot with its numbers', () => {
    const svg = chart(stats.series, false)
    expect(svg.match(/<polyline /g)).toHaveLength(2)
    const tips = svg.split('class="analytics-tip"').slice(1)
    expect(tips).toHaveLength(2)
    for (const shown of [
      '12-06',
      'Pageviews',
      '>8<',
      'Visitors',
      '>3<',
      'Peak players',
      '>9<',
    ])
      expect(tips[1]).toContain(shown)
    expect(svg).not.toContain('<title>')
  })

  it('stays inside the chart when there are more players than pageviews', () => {
    const points = [
      ...chart(stats.series, false).matchAll(/<polyline points="([^"]+)"/g),
    ]
      .flatMap(([, list]) => list.split(' ').map(point => Number(point.split(',')[1])))
    expect(Math.min(...points)).toBeGreaterThanOrEqual(34)
  })

  it('serves the stylesheet that shows the labels on hover', async () => {
    const app = express()
    const pages: AdminPage[] = []
    const admin = {
      url: (path = '') => `/admin/${path}`,
      page: (page: AdminPage) => void pages.push(page),
    } as unknown as AdminApi
    const store = new MemoryStore()
    mountAdminPage(app, admin, () => store, () => ['memory'])
    const content = await pages[0].render({ query: {} } as express.Request) as AdminPageContent

    const listening = app.listen(0)
    await new Promise(resolve => listening.once('listening', resolve))
    const res = await fetch(`http://127.0.0.1:${(listening.address() as AddressInfo).port}${content.styles![0]}`)
    expect(res.headers.get('content-type')).toContain('text/css')
    expect(await res.text()).toContain('.analytics-slot:hover .analytics-tip')
    await new Promise(resolve => listening.close(resolve))
  })
})
