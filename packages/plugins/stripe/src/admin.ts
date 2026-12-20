import type { AdminApi } from '@mavonengine/core/Plugins/types'
import type { Express, Request, RequestHandler, Response } from 'express'
import type { PlanInfo, ProductInfo, SubscriptionStatus } from './protocol'
import type { NewPlan, NewProduct, Plan, Product } from './server'
import type StripeStore from './store'
import type { OrderRecord, SubscriptionRecord } from './store'
import type { Stripe } from './stripe'
import { PLAN_ID_RE } from './protocol'
import { currencyDigits, formatAmount, idOf, isStripeError, wholeUnitsOnly } from './stripe'

/**
 * The plugin's pages in the game server's admin panel (`/admin/stripe/`): every subscription with its account and
 * buttons to cancel and resume, what was bought once, the payments as Stripe has them, and the plans and products,
 * with forms to make them. Plain HTML forms, no script, behind the panel's login. Subscriptions and orders come from
 * the server's database, payments from Stripe.
 */

export interface AdminPageDeps {
  /** Stripe's SDK, undefined while the plugin has no secret key */
  client(): Stripe | undefined
  /** The subscriptions, undefined while the plugin has no database */
  store(): StripeStore | undefined
  plans(): Promise<Map<string, Plan>>
  /** Whether a plan is one of mavonengine.json, which the panel can't archive */
  fromOptions(id: string): boolean
  planInfo(plan: Plan): Promise<PlanInfo>
  createPlan(plan: NewPlan): Promise<Plan>
  archivePlan(id: string): Promise<void>
  products(): Promise<Map<string, Product>>
  /** Whether a product is one of mavonengine.json, which the panel can't archive */
  productFromOptions(id: string): boolean
  productInfo(product: Product): Promise<ProductInfo>
  createProduct(product: NewProduct): Promise<Product>
  archiveProduct(id: string): Promise<void>
  /** Set a subscription to end with its period, or to go on */
  setEnding(subscription: string, ending: boolean): Promise<void>
  isActive(status: SubscriptionStatus): boolean
  /** The name of an account, undefined for one that is gone */
  accountName(id: string): Promise<string | undefined>
  /** Whether the secret key is a test mode key. Undefined without one */
  testMode(): boolean | undefined
  /** What is wrong with the setup */
  problems(): string[]
  logger?: { info(message: string): void, warn(message: string): void } | null
}

export const ADMIN_PAGE = 'stripe'
export const PAGE_SIZE = 50
export const PAYMENTS_PAGE_SIZE = 25

const MAX_FORM_BYTES = 4096
const LIVE: readonly SubscriptionStatus[] = [
  'trialing',
  'active',
  'past_due',
  'unpaid',
  'paused',
]
const INTERVALS = ['day', 'week', 'month', 'year'] as const
const AMOUNT_RE = /^\d{1,9}(?:\.(\d{1,3}))?$/
const STRIPE_ID_RE = /^\w{1,255}$/
const HTML_SPECIAL_RE = /[&<>"']/g
const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\'': '&#39;',
}

export function escapeHtml(text: string): string {
  return text.replace(HTML_SPECIAL_RE, char => HTML_ESCAPES[char])
}

const NOTICES: Record<string, { text: string, error?: boolean }> = {
  'cancelled': { text: 'The subscription ends when the period that is paid for runs out.' },
  'resumed': { text: 'The subscription renews again.' },
  'plan-made': { text: 'The plan is made: players can subscribe to it.' },
  'plan-archived': { text: 'The plan is off sale. Who is subscribed stays so and keeps paying.' },
  'product-made': { text: 'The product is made: players can buy it.' },
  'product-archived': { text: 'The product is off sale. What was bought stays bought.' },
  'missing': { text: 'There is no such subscription any more.', error: true },
  'unavailable': { text: 'Stripe is unavailable: the plugin lacks its secret key or a database.', error: true },
}

const REASONS: Record<string, string> = {
  subscription_create: 'First payment',
  subscription_cycle: 'Renewal',
  subscription_update: 'Change of plan',
  subscription_threshold: 'Usage',
  manual: 'Manual',
}

/** Registered symbol core reads a route's description from */
const ROUTE_DOC = Symbol.for('mavonengine.routeDoc')

function describe(doc: { summary: string, description?: string, params?: Record<string, string>, response?: string }): RequestHandler {
  const handler: RequestHandler = (_req, _res, next) => next()
  ;(handler as unknown as Record<symbol, unknown>)[ROUTE_DOC] = doc
  return handler
}

const DASH = '<span class="adm-muted">—</span>'

/** `2026-11-22 10:04`, in UTC, or a dash */
function formatTime(iso: string | null | undefined): string {
  if (!iso)
    return DASH
  return `<time class="adm-nowrap" datetime="${escapeHtml(iso)}" title="${escapeHtml(iso)}">${escapeHtml(iso.slice(0, 16).replace('T', ' '))}</time>`
}

function badge(text: string, cls = ''): string {
  return `<span class="adm-badge${cls
    ? ` ${cls}`
    : ''}">${escapeHtml(text)}</span>`
}

function card(label: string, value: number | string): string {
  return `<div class="adm-card"><h2>${escapeHtml(label)}</h2><div class="adm-stat">${escapeHtml(String(value))}</div></div>`
}

function queryString(params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '' && value !== 0)
      query.set(key, String(value))
  }
  const text = query.toString()
  return text
    ? `?${text}`
    : ''
}

/**
 * Whether a form post came from the panel itself. The panel logs in with HTTP Basic auth, which the browser sends
 * with any request to the server, also one another site makes it send: without this, a page elsewhere could cancel
 * subscriptions in the name of a logged in admin. Tools that send neither header aren't browsers and pass.
 */
export function sameOrigin(req: Request): boolean {
  // What browsers say about where a request comes from. Trusted over Origin, which the panel's
  // `Referrer-Policy: no-referrer` turns into `null` on its own form posts
  const site = req.headers['sec-fetch-site']
  if (site)
    return site === 'same-origin' || site === 'none'

  // Older browsers: Origin, when they send one. `null` can't be told apart from another site's
  const origin = req.headers.origin
  if (!origin)
    return true
  try {
    return new URL(origin).host === req.headers.host
  }
  catch {
    return false
  }
}

function readForm(req: Request): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      raw += chunk
      if (raw.length > MAX_FORM_BYTES) {
        reject(new Error('Form too large'))
        req.destroy()
      }
    })
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(raw))))
    req.on('error', reject)
  })
}

/** What the last button did, and what is wrong with the setup */
function notices(req: Request, deps: AdminPageDeps): string {
  const name = typeof req.query.notice === 'string'
    ? req.query.notice
    : ''
  const said = name === 'error' && typeof req.query.message === 'string'
    ? {
        text: req.query.message.slice(0, 500),
        error: true,
      }
    : NOTICES[name]
  return [
    ...deps.problems().map(problem => ({ text: problem, error: true })),
    ...(said
      ? [said]
      : []),
  ].map(notice => `<p class="adm-notice${notice.error
    ? ' adm-danger'
    : ''}">${escapeHtml(notice.text)}</p>`).join('\n  ')
}

/** A link to something in Stripe's dashboard, in the mode the secret key is of */
function dashboardLink(deps: AdminPageDeps, path: string, label: string): string {
  const mode = deps.testMode()
    ? 'test/'
    : ''
  return `<a class="adm-link adm-small" href="${escapeHtml(`https://dashboard.stripe.com/${mode}${path}`)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
}

function statusBadge(deps: AdminPageDeps, status: SubscriptionStatus): string {
  return badge(status.replace('_', ' '), deps.isActive(status)
    ? 'adm-success'
    : status === 'past_due' || status === 'unpaid'
      ? 'adm-danger'
      : status === 'canceled' || status === 'incomplete_expired'
        ? 'adm-muted'
        : 'adm-warning')
}

/** Accounts by id with their names, asked for once each */
async function namesOf(deps: AdminPageDeps, accounts: string[]): Promise<Map<string, string | undefined>> {
  const unique = [
    ...new Set(accounts),
  ]
  return new Map(await Promise.all(unique.map(async id => [id, await deps.accountName(id)] as const)))
}

function accountCell(id: string | undefined, names: Map<string, string | undefined>): string {
  if (!id)
    return DASH
  const name = names.get(id)
  return `${name
    ? escapeHtml(name)
    : '<span class="adm-muted">deleted account</span>'}<br><span class="adm-muted adm-small">${escapeHtml(id)}</span>`
}

function subscriptionRow(deps: AdminPageDeps, record: SubscriptionRecord, names: Map<string, string | undefined>, actionBase: string, back: string): string {
  const action = (name: 'cancel' | 'resume', label: string, cls = '') => `<form class="adm-inline-form" method="post" action="${escapeHtml(`${actionBase}/${encodeURIComponent(record.id)}/${name}`)}">
          <input type="hidden" name="back" value="${escapeHtml(back)}">
          <button type="submit" class="adm-button${cls
            ? ` ${cls}`
            : ''}">${escapeHtml(label)}</button>
        </form>`
  const live = LIVE.includes(record.status)

  return `<tr>
      <td>${accountCell(record.account, names)}</td>
      <td>${record.plan
        ? escapeHtml(record.plan)
        : DASH}</td>
      <td>${statusBadge(deps, record.status)}${live && record.cancelAtPeriodEnd
        ? ` ${badge('ending', 'adm-warning')}`
        : ''}</td>
      <td>${live
        ? `${record.cancelAtPeriodEnd
          ? 'Ends'
          : 'Renews'} ${formatTime(record.currentPeriodEnd)}`
        : DASH}</td>
      <td>${dashboardLink(deps, `subscriptions/${record.id}`, record.id)}<br>${dashboardLink(deps, `customers/${record.customer}`, record.customer)}</td>
      <td><div class="adm-actions">
        ${!live
          ? ''
          : record.cancelAtPeriodEnd
            ? action('resume', 'Resume')
            : action('cancel', 'Cancel', 'adm-button-danger')}
      </div></td>
    </tr>`
}

async function renderSubscriptions(req: Request, admin: AdminApi, deps: AdminPageDeps): Promise<{ html: string }> {
  const store = deps.store()
  if (!store)
    return { html: `<div class="adm-page">${notices(req, deps)}</div>` }

  const onlyLive = req.query.show === 'live'
  const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0))
  const pageUrl = `${admin.url(ADMIN_PAGE)}/`
  const [{ subscriptions, total }, counts, plans] = await Promise.all([
    store.list(PAGE_SIZE, offset, onlyLive
      ? LIVE
      : undefined),
    store.counts(),
    deps.plans(),
  ])
  const names = await namesOf(deps, subscriptions.map(record => record.account))

  const show = onlyLive
    ? 'live'
    : undefined
  // Where a button sends the admin back to: this page as it is, without the notice of the last one
  const back = `${pageUrl}${queryString({ show, offset })}`
  const actionBase = admin.url(`${ADMIN_PAGE}/actions/subscriptions`)
  const to = Math.min(total, offset + subscriptions.length)
  const pagerLink = (href: string | undefined, label: string) => href
    ? `<a class="adm-button" href="${escapeHtml(href)}">${label}</a>`
    : `<a class="adm-button" aria-disabled="true">${label}</a>`
  const previous = offset > 0
    ? `${pageUrl}${queryString({
      show,
      offset: Math.max(0, offset - PAGE_SIZE),
    })}`
    : undefined
  const next = to < total
    ? `${pageUrl}${queryString({ show, offset: offset + PAGE_SIZE })}`
    : undefined
  const mode = deps.testMode()

  const html = `<div class="adm-page">
  ${notices(req, deps)}
  <div class="adm-cards">
    ${card('Active', (counts.active ?? 0) + (counts.trialing ?? 0))}
    ${card('In trial', counts.trialing ?? 0)}
    ${card('Payment failed', (counts.past_due ?? 0) + (counts.unpaid ?? 0))}
    ${card('Ended', counts.canceled ?? 0)}
    ${card('Plans', plans.size)}
    ${card('Mode', mode === undefined
      ? '—'
      : mode
        ? 'Test'
        : 'Live')}
  </div>
  <div class="adm-toolbar">
    <a class="adm-button${onlyLive
      ? ''
      : ' adm-button-primary'}" href="${escapeHtml(pageUrl)}">All</a>
    <a class="adm-button${onlyLive
      ? ' adm-button-primary'
      : ''}" href="${escapeHtml(`${pageUrl}?show=live`)}">Running</a>
    <span class="adm-spacer"></span>
    <span class="adm-muted">${total === 0
      ? 0
      : offset + 1}–${to} of ${total}</span>
  </div>
  ${subscriptions.length
    ? `<div class="adm-table-wrap"><table class="adm-table">
    <thead><tr><th>Account</th><th>Plan</th><th>Status</th><th>Period</th><th>At Stripe</th><th></th></tr></thead>
    <tbody>
    ${subscriptions.map(record => subscriptionRow(deps, record, names, actionBase, back)).join('\n    ')}
    </tbody>
  </table></div>`
    : `<p class="adm-muted">${onlyLive
      ? 'No subscription is running.'
      : 'Nobody subscribed yet.'}</p>`}
  ${previous || next
    ? `<div class="adm-pager">${pagerLink(previous, '← Newer')}${pagerLink(next, 'Older →')}</div>`
    : ''}
</div>`
  return { html }
}

function invoiceBadge(status: string | null): string {
  return badge(status ?? 'unknown', status === 'paid'
    ? 'adm-success'
    : status === 'open'
      ? 'adm-warning'
      : status === 'uncollectible'
        ? 'adm-danger'
        : 'adm-muted')
}

function paymentRow(deps: AdminPageDeps, invoice: Stripe.Invoice, accounts: Map<string, string>, names: Map<string, string | undefined>): string {
  const customer = idOf(invoice.customer)
  const account = customer
    ? accounts.get(customer)
    : undefined
  // What was paid when it is, else what is asked for
  const amount = invoice.status === 'paid'
    ? invoice.amount_paid
    : invoice.total
  return `<tr>
      <td>${formatTime(new Date(invoice.created * 1000).toISOString())}</td>
      <td>${account
        ? accountCell(account, names)
        : customer
          ? `<span class="adm-muted">${escapeHtml(invoice.customer_email ?? invoice.customer_name ?? 'No account of the game')}</span>`
          : DASH}</td>
      <td class="adm-nowrap">${escapeHtml(formatAmount(amount, invoice.currency))}</td>
      <td>${invoiceBadge(invoice.status)}</td>
      <td>${escapeHtml(REASONS[invoice.billing_reason ?? ''] ?? invoice.billing_reason ?? '')}</td>
      <td>${invoice.id
        ? dashboardLink(deps, `invoices/${invoice.id}`, invoice.number ?? invoice.id)
        : DASH}${invoice.hosted_invoice_url
        ? `<br><a class="adm-link adm-small" href="${escapeHtml(invoice.hosted_invoice_url)}" target="_blank" rel="noopener noreferrer">Invoice page</a>`
        : ''}</td>
    </tr>`
}

async function renderPayments(req: Request, admin: AdminApi, deps: AdminPageDeps): Promise<{ html: string, title: string }> {
  const title = 'Payments'
  const client = deps.client()
  const store = deps.store()
  if (!client || !store)
    return { title, html: `<div class="adm-page">${notices(req, deps)}</div>` }

  const after = typeof req.query.after === 'string' && STRIPE_ID_RE.test(req.query.after)
    ? req.query.after
    : undefined
  const pageUrl = `${admin.url(`${ADMIN_PAGE}/payments`)}/`
  let list: Stripe.ApiList<Stripe.Invoice>
  try {
    list = await client.invoices.list({
      limit: PAYMENTS_PAGE_SIZE,
      ...(after && { starting_after: after }),
    })
  }
  catch (err) {
    if (!isStripeError(err))
      throw err
    return { title, html: `<div class="adm-page">${notices(req, deps)}<p class="adm-notice adm-danger">Stripe could not be asked for the payments: ${escapeHtml(err.message)}</p></div>` }
  }

  const invoices = list.data
  const accounts = await store.accountsOf(invoices.map(invoice => idOf(invoice.customer)).filter((id): id is string => !!id))
  const names = await namesOf(deps, [
    ...accounts.values(),
  ])
  const last = invoices.at(-1)?.id

  const html = `<div class="adm-page">
  ${notices(req, deps)}
  <p class="adm-muted">The invoices of the Stripe account, the newest first, as Stripe has them right now: every first payment, renewal and failed payment.</p>
  ${invoices.length
    ? `<div class="adm-table-wrap"><table class="adm-table">
    <thead><tr><th>Date</th><th>Account</th><th>Amount</th><th>Status</th><th>For</th><th>At Stripe</th></tr></thead>
    <tbody>
    ${invoices.map(invoice => paymentRow(deps, invoice, accounts, names)).join('\n    ')}
    </tbody>
  </table></div>`
    : '<p class="adm-muted">No payments yet.</p>'}
  ${after || (list.has_more && last)
    ? `<div class="adm-pager">${after
      ? `<a class="adm-button" href="${escapeHtml(pageUrl)}">← Newest</a>`
      : ''}${list.has_more && last
      ? `<a class="adm-button" href="${escapeHtml(`${pageUrl}${queryString({ after: last })}`)}">Older →</a>`
      : ''}</div>`
    : ''}
</div>`
  return { title, html }
}

function orderRow(deps: AdminPageDeps, record: OrderRecord, names: Map<string, string | undefined>, productNames: Map<string, Product>): string {
  const product = record.product
    ? productNames.get(record.product)
    : undefined
  return `<tr>
      <td>${formatTime(record.createdAt)}</td>
      <td>${accountCell(record.account, names)}</td>
      <td>${record.product
        ? `${escapeHtml(product?.name ?? record.product)}<br><code class="adm-small">${escapeHtml(record.product)}</code>`
        : DASH}</td>
      <td>${record.quantity}</td>
      <td class="adm-nowrap">${record.currency
        ? escapeHtml(formatAmount(record.amount, record.currency))
        : DASH}</td>
      <td>${badge(record.status, record.status === 'paid'
        ? 'adm-success'
        : 'adm-muted')}</td>
      <td>${record.paymentIntent
        ? dashboardLink(deps, `payments/${record.paymentIntent}`, record.paymentIntent)
        : DASH}</td>
    </tr>`
}

async function renderOrders(req: Request, admin: AdminApi, deps: AdminPageDeps): Promise<{ html: string, title: string }> {
  const title = 'Orders'
  const store = deps.store()
  if (!store)
    return { title, html: `<div class="adm-page">${notices(req, deps)}</div>` }

  const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0))
  const pageUrl = `${admin.url(`${ADMIN_PAGE}/orders`)}/`
  const [{ orders, total }, products] = await Promise.all([
    store.listOrders(PAGE_SIZE, offset),
    deps.products(),
  ])
  const names = await namesOf(deps, orders.map(record => record.account))
  const to = Math.min(total, offset + orders.length)
  const previous = offset > 0
    ? `${pageUrl}${queryString({
      offset: Math.max(0, offset - PAGE_SIZE),
    })}`
    : undefined
  const next = to < total
    ? `${pageUrl}${queryString({ offset: offset + PAGE_SIZE })}`
    : undefined
  const pagerLink = (href: string | undefined, label: string) => href
    ? `<a class="adm-button" href="${escapeHtml(href)}">${label}</a>`
    : `<a class="adm-button" aria-disabled="true">${label}</a>`

  const html = `<div class="adm-page">
  ${notices(req, deps)}
  <div class="adm-toolbar">
    <span class="adm-muted">What players bought once, the newest first. A refund is made in Stripe's dashboard, by the link of the payment, and shows here once all of it is paid back.</span>
    <span class="adm-spacer"></span>
    <span class="adm-muted">${total === 0
      ? 0
      : offset + 1}–${to} of ${total}</span>
  </div>
  ${orders.length
    ? `<div class="adm-table-wrap"><table class="adm-table">
    <thead><tr><th>Date</th><th>Account</th><th>Product</th><th>Quantity</th><th>Paid</th><th>Status</th><th>At Stripe</th></tr></thead>
    <tbody>
    ${orders.map(record => orderRow(deps, record, names, products)).join('\n    ')}
    </tbody>
  </table></div>`
    : '<p class="adm-muted">Nobody bought anything yet.</p>'}
  ${previous || next
    ? `<div class="adm-pager">${pagerLink(previous, '← Newer')}${pagerLink(next, 'Older →')}</div>`
    : ''}
</div>`
  return { title, html }
}

function productRow(deps: AdminPageDeps, product: ProductInfo, price: string, actionBase: string): string {
  const fromOptions = deps.productFromOptions(product.id)
  return `<tr>
      <td><code>${escapeHtml(product.id)}</code></td>
      <td>${escapeHtml(product.name)}</td>
      <td class="adm-nowrap">${product.amount !== undefined && product.currency
        ? escapeHtml(formatAmount(product.amount, product.currency))
        : DASH}</td>
      <td>${product.once
        ? 'Once per account'
        : 'Again and again'}</td>
      <td>${fromOptions
        ? badge('mavonengine.json', 'adm-muted')
        : badge('Stripe')}</td>
      <td>${dashboardLink(deps, `prices/${price}`, price)}</td>
      <td><div class="adm-actions">${fromOptions
        ? ''
        : `<form class="adm-inline-form" method="post" action="${escapeHtml(`${actionBase}/${encodeURIComponent(product.id)}/archive`)}">
          <button type="submit" class="adm-button adm-button-danger">Take off sale</button>
        </form>`}</div></td>
    </tr>`
}

async function renderProducts(req: Request, admin: AdminApi, deps: AdminPageDeps): Promise<{ html: string, title: string }> {
  const title = 'Products'
  if (!deps.client() || !deps.store())
    return { title, html: `<div class="adm-page">${notices(req, deps)}</div>` }

  const products = [
    ...(await deps.products()).values(),
  ]
  const infos = await Promise.all(products.map(product => deps.productInfo(product)))
  const actionBase = admin.url(`${ADMIN_PAGE}/actions/products`)

  const html = `<div class="adm-page">
  ${notices(req, deps)}
  ${products.length
    ? `<div class="adm-table-wrap"><table class="adm-table">
    <thead><tr><th>Product</th><th>Name</th><th>Price</th><th>Bought</th><th>From</th><th>At Stripe</th><th></th></tr></thead>
    <tbody>
    ${infos.map((product, index) => productRow(deps, product, products[index].price, actionBase)).join('\n    ')}
    </tbody>
  </table></div>`
    : '<p class="adm-muted">There is nothing to buy yet. Make a product below.</p>'}
  <h2 class="adm-section-title">New product</h2>
  <p class="adm-muted">Makes a product in Stripe with a one-time price. Players can buy it right away, by the product's id: <code>buy('gems-500')</code>.</p>
  <form class="adm-toolbar" method="post" action="${escapeHtml(actionBase)}">
    <input class="adm-input" name="id" required pattern="[a-z][a-z0-9_\\-]{0,31}" placeholder="Id, e.g. gems-500" aria-label="Product id">
    <input class="adm-input" name="name" required maxlength="250" placeholder="Name, e.g. 500 gems" aria-label="Name">
    <input class="adm-input" name="amount" required inputmode="decimal" pattern="[0-9]+(\\.[0-9]+)?" placeholder="Price, e.g. 4.99" aria-label="Price">
    <input class="adm-input" name="currency" required pattern="[A-Za-z]{3}" value="usd" size="4" aria-label="Currency">
    <select class="adm-input" name="once" aria-label="How often an account buys it">
      <option value="" selected>Bought again and again</option>
      <option value="1">Bought once per account</option>
    </select>
    <button type="submit" class="adm-button adm-button-primary">Make product</button>
  </form>
</div>`
  return { title, html }
}

function planRow(deps: AdminPageDeps, plan: PlanInfo, price: string, actionBase: string): string {
  const fromOptions = deps.fromOptions(plan.id)
  const cost = plan.amount !== undefined && plan.currency
    ? `${formatAmount(plan.amount, plan.currency)} every ${plan.intervalCount && plan.intervalCount > 1
      ? `${plan.intervalCount} ${plan.interval}s`
      : plan.interval ?? 'period'}`
    : undefined
  return `<tr>
      <td><code>${escapeHtml(plan.id)}</code></td>
      <td>${escapeHtml(plan.name)}</td>
      <td class="adm-nowrap">${cost
        ? escapeHtml(cost)
        : DASH}</td>
      <td>${plan.trialDays
        ? `${plan.trialDays} days`
        : DASH}</td>
      <td>${fromOptions
        ? badge('mavonengine.json', 'adm-muted')
        : badge('Stripe')}</td>
      <td>${dashboardLink(deps, `prices/${price}`, price)}</td>
      <td><div class="adm-actions">${fromOptions
        ? ''
        : `<form class="adm-inline-form" method="post" action="${escapeHtml(`${actionBase}/${encodeURIComponent(plan.id)}/archive`)}">
          <button type="submit" class="adm-button adm-button-danger">Take off sale</button>
        </form>`}</div></td>
    </tr>`
}

async function renderPlans(req: Request, admin: AdminApi, deps: AdminPageDeps): Promise<{ html: string, title: string }> {
  const title = 'Plans'
  if (!deps.client() || !deps.store())
    return { title, html: `<div class="adm-page">${notices(req, deps)}</div>` }

  const plans = [
    ...(await deps.plans()).values(),
  ]
  const infos = await Promise.all(plans.map(plan => deps.planInfo(plan)))
  const actionBase = admin.url(`${ADMIN_PAGE}/actions/plans`)

  const html = `<div class="adm-page">
  ${notices(req, deps)}
  ${plans.length
    ? `<div class="adm-table-wrap"><table class="adm-table">
    <thead><tr><th>Plan</th><th>Name</th><th>Price</th><th>Trial</th><th>From</th><th>At Stripe</th><th></th></tr></thead>
    <tbody>
    ${infos.map((plan, index) => planRow(deps, plan, plans[index].price, actionBase)).join('\n    ')}
    </tbody>
  </table></div>`
    : '<p class="adm-muted">There is no plan to subscribe to yet. Make one below.</p>'}
  <h2 class="adm-section-title">New plan</h2>
  <p class="adm-muted">Makes a product in Stripe with a recurring price. Players can subscribe to it right away, by the plan's id: <code>subscribe('pro')</code>.</p>
  <form class="adm-toolbar" method="post" action="${escapeHtml(actionBase)}">
    <input class="adm-input" name="id" required pattern="[a-z][a-z0-9_\\-]{0,31}" placeholder="Id, e.g. pro" aria-label="Plan id">
    <input class="adm-input" name="name" required maxlength="250" placeholder="Name, e.g. Pro" aria-label="Name">
    <input class="adm-input" name="amount" required inputmode="decimal" pattern="[0-9]+(\\.[0-9]+)?" placeholder="Price, e.g. 4.99" aria-label="Price">
    <input class="adm-input" name="currency" required pattern="[A-Za-z]{3}" value="usd" size="4" aria-label="Currency">
    <select class="adm-input" name="interval" aria-label="Billed every">
      ${INTERVALS.map(interval => `<option value="${interval}"${interval === 'month'
        ? ' selected'
        : ''}>per ${interval}</option>`).join('')}
    </select>
    <input class="adm-input" name="trialDays" inputmode="numeric" pattern="[0-9]*" size="10" placeholder="Trial days" aria-label="Trial days">
    <button type="submit" class="adm-button adm-button-primary">Make plan</button>
  </form>
</div>`
  return { title, html }
}

/** The id, name and price a form asks for, the price in the currency's smallest unit. Throws with what is wrong in words */
function pricedFromForm(form: Record<string, string>, what: string): { id: string, name: string, amount: number, currency: string } {
  const id = (form.id ?? '').trim()
  const currency = (form.currency ?? '').trim().toLowerCase()
  const amount = (form.amount ?? '').trim()
  const decimals = AMOUNT_RE.exec(amount)
  if (!PLAN_ID_RE.test(id))
    throw new Error(`A ${what}'s id is lowercase letters, digits, "_" and "-", starting with a letter`)
  if (!decimals)
    throw new Error('The price is a number, e.g. 4.99')
  const digits = currencyDigits(currency)
  // 500 ISK is typed as 500, and sent to Stripe as 50000
  if (wholeUnitsOnly(currency) && decimals[1])
    throw new Error(`A price in ${currency.toUpperCase()} has no digits after the point`)
  if ((decimals[1]?.length ?? 0) > digits)
    throw new Error(`A price in ${currency.toUpperCase()} has at most ${digits} digits after the point`)
  return {
    id,
    name: (form.name ?? '').trim(),
    amount: Math.round(Number(amount) * 10 ** digits),
    currency,
  }
}

/** What the New product form asks for, as `createProduct()` takes it. Throws with what is wrong in words */
export function productFromForm(form: Record<string, string>): NewProduct {
  return {
    ...pricedFromForm(form, 'product'),
    ...(!!form.once && { once: true }),
  }
}

/** What the New plan form asks for, as `createPlan()` takes it. Throws with what is wrong in words */
export function planFromForm(form: Record<string, string>): NewPlan {
  const trialDays = Number(form.trialDays || 0)
  return {
    ...pricedFromForm(form, 'plan'),
    interval: INTERVALS.find(interval => interval === form.interval) ?? 'month',
    ...(Number.isInteger(trialDays) && trialDays > 0 && { trialDays }),
  }
}

/**
 * Add the Stripe page with the subscriptions, with Orders, Payments, Plans and Products below it, and the routes
 * their buttons post to.
 */
export function mountAdminPages(app: Express, admin: AdminApi, deps: AdminPageDeps): void {
  const base = admin.url(ADMIN_PAGE)

  admin.page({
    path: ADMIN_PAGE,
    label: 'Stripe',
    order: 30,
    children: [
      {
        label: 'Orders',
        href: 'orders',
        render: req => renderOrders(req, admin, deps),
      },
      {
        label: 'Payments',
        href: 'payments',
        render: req => renderPayments(req, admin, deps),
      },
      {
        label: 'Plans',
        href: 'plans',
        render: req => renderPlans(req, admin, deps),
      },
      {
        label: 'Products',
        href: 'products',
        render: req => renderProducts(req, admin, deps),
      },
    ],
    render: req => renderSubscriptions(req, admin, deps),
  })

  /** Run a button's route: only for the panel's own forms, and back to a page of this plugin's when done */
  const action = (fallback: string, handle: (req: Request, form: Record<string, string>) => Promise<string>): RequestHandler => (req: Request, res: Response) => {
    void (async () => {
      if (!sameOrigin(req)) {
        deps.logger?.warn(`Stripe: refused an admin panel action from another site (${req.headers.origin ?? req.headers['sec-fetch-site']})`)
        res.status(403).type('text/plain').send('Only the admin panel can do that\n')
        return
      }
      const form = await readForm(req)
      // Only back to a page of this plugin's: anything else would make this an open redirect
      const back = typeof form.back === 'string' && form.back.startsWith(`${base}/`) && !form.back.includes('\\')
        ? form.back
        : `${base}/${fallback}`
      const goBack = (params: Record<string, string>) => {
        const url = new URL(back, 'http://panel')
        url.searchParams.delete('notice')
        url.searchParams.delete('message')
        for (const [key, value] of Object.entries(params))
          url.searchParams.set(key, value)
        res.redirect(303, `${url.pathname}${url.search}`)
      }

      if (!deps.client() || !deps.store()) {
        goBack({ notice: 'unavailable' })
        return
      }
      try {
        goBack({ notice: await handle(req, form) })
      }
      catch (err) {
        // What Stripe or the plugin says is wrong is the admin's to read. Anything else is a bug, and logged
        const status = (err as { status?: unknown })?.status
        if (status === 404) {
          goBack({ notice: 'missing' })
          return
        }
        if (!(err instanceof Error) || (!isStripeError(err) && err.name !== 'PlanError' && err.constructor !== Error))
          throw err
        goBack({
          notice: 'error',
          message: err.message.slice(0, 500),
        })
      }
    })().catch((err: unknown) => {
      deps.logger?.warn(`Stripe: an admin panel action failed: ${(err as Error)?.message ?? err}`)
      if (!res.headersSent)
        res.status(500).type('text/plain').send('Something went wrong\n')
    })
  }

  // Under the panel's path, so behind its login already
  app.post(`${base}/actions/subscriptions/:id/:action`, describe({
    summary: 'An admin panel button: cancel a subscription at the end of its period, or take that back',
    params: { id: 'Stripe\'s id of the subscription', action: '`cancel` or `resume`' },
    response: 'A redirect back to the page the button was on',
  }), action('', async (req) => {
    const name = String(req.params.action)
    const id = String(req.params.id)
    if ((name !== 'cancel' && name !== 'resume') || !STRIPE_ID_RE.test(id))
      throw Object.assign(new Error('Unknown action'), { status: 404 })
    await deps.setEnding(id, name === 'cancel')
    deps.logger?.info(`Stripe: ${name === 'cancel'
      ? 'cancelled'
      : 'resumed'} the subscription ${id} from the admin panel`)
    return name === 'cancel'
      ? 'cancelled'
      : 'resumed'
  }))

  app.post(`${base}/actions/plans`, describe({
    summary: 'The admin panel\'s New plan form: make a product in Stripe with a recurring price',
    response: 'A redirect back to the Plans page',
  }), action('plans/', async (_req, form) => {
    await deps.createPlan(planFromForm(form))
    return 'plan-made'
  }))

  app.post(`${base}/actions/plans/:id/archive`, describe({
    summary: 'An admin panel button: take a plan off sale, by archiving its price in Stripe',
    params: { id: 'Id of the plan' },
    response: 'A redirect back to the Plans page',
  }), action('plans/', async (req) => {
    await deps.archivePlan(String(req.params.id))
    return 'plan-archived'
  }))

  app.post(`${base}/actions/products`, describe({
    summary: 'The admin panel\'s New product form: make a product in Stripe with a one-time price',
    response: 'A redirect back to the Products page',
  }), action('products/', async (_req, form) => {
    await deps.createProduct(productFromForm(form))
    return 'product-made'
  }))

  app.post(`${base}/actions/products/:id/archive`, describe({
    summary: 'An admin panel button: take a product off sale, by archiving its price in Stripe',
    params: { id: 'Id of the product' },
    response: 'A redirect back to the Products page',
  }), action('products/', async (req) => {
    await deps.archiveProduct(String(req.params.id))
    return 'product-archived'
  }))
}
