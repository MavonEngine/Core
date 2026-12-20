import type { PluginDatabase, PluginMigration, PluginTable } from '@mavonengine/core/Plugins/types'
import type { SubscriptionStatus } from './protocol'

/*
 * Four tables:
 * - `customers`: the Stripe customer of an account, one each. Made the first time the account goes to pay
 * - `subscriptions`: what Stripe last said of every subscription of those customers, by Stripe's id. Stripe is where
 *   they are kept: this is a copy to answer from without asking Stripe
 * - `events`: the ids of the webhooks that were handled, so one Stripe sends twice is handled once
 *
 * - `orders`: what accounts bought once, one row per Checkout that was paid. Unlike subscriptions these are only kept
 *   here: Stripe has the payment, the server what it was for
 *
 * Times are ISO strings, which sort like the times they are on every database.
 */

export type OrderStatus = 'paid' | 'refunded'

/** Something an account bought, as the server keeps it */
export interface OrderRecord {
  /** Stripe's id of the Checkout it was paid at, `cs_…` */
  id: string
  account: string
  customer: string | null
  /** The product of the game it is of, null for one the game doesn't know */
  product: string | null
  /** Stripe's id of the price, `price_…`. What was paid is `amount` */
  price: string | null
  quantity: number
  /** What was paid in all, in the currency's smallest unit */
  amount: number
  currency: string
  status: OrderStatus
  /** Stripe's id of the payment, `pi_…`, by which a refund names it */
  paymentIntent: string | null
  createdAt: string
}

interface OrderRow {
  id: string
  account: string
  customer: string | null
  product: string | null
  price_id: string | null
  quantity: number
  amount: number
  currency: string
  status: string
  payment_intent: string | null
  created_at: string
}

function order(row: OrderRow): OrderRecord {
  return {
    id: row.id,
    account: row.account,
    customer: row.customer,
    product: row.product,
    price: row.price_id,
    quantity: Number(row.quantity),
    amount: Number(row.amount),
    currency: row.currency,
    status: row.status as OrderStatus,
    paymentIntent: row.payment_intent,
    createdAt: row.created_at,
  }
}

export const migrations: Record<string, PluginMigration> = {
  '001_create_stripe': {
    async up(db, { table }) {
      await db.schema
        .createTable(table('customers'))
        .addColumn('account', 'varchar(255)', c => c.primaryKey())
        .addColumn('customer', 'varchar(255)', c => c.notNull())
        .addColumn('created_at', 'varchar(32)', c => c.notNull())
        .execute()

      // Webhooks name the customer, not the account
      await db.schema
        .createIndex(`${table('customers')}_customer`)
        .on(table('customers'))
        .column('customer')
        .execute()

      await db.schema
        .createTable(table('subscriptions'))
        .addColumn('id', 'varchar(255)', c => c.primaryKey())
        .addColumn('account', 'varchar(255)', c => c.notNull())
        .addColumn('customer', 'varchar(255)', c => c.notNull())
        .addColumn('plan', 'varchar(64)')
        .addColumn('price_id', 'varchar(255)')
        .addColumn('status', 'varchar(32)', c => c.notNull())
        .addColumn('cancel_at_period_end', 'integer', c => c.notNull().defaultTo(0))
        .addColumn('current_period_end', 'varchar(32)')
        .addColumn('created_at', 'varchar(32)', c => c.notNull())
        .addColumn('updated_at', 'varchar(32)', c => c.notNull())
        .execute()

      await db.schema
        .createIndex(`${table('subscriptions')}_account`)
        .on(table('subscriptions'))
        .column('account')
        .execute()

      await db.schema
        .createTable(table('events'))
        .addColumn('id', 'varchar(255)', c => c.primaryKey())
        .addColumn('created_at', 'varchar(32)', c => c.notNull())
        .execute()
    },
  },
}

migrations['002_create_stripe_orders'] = {
  async up(db, { table }) {
    await db.schema
      .createTable(table('orders'))
      .addColumn('id', 'varchar(255)', c => c.primaryKey())
      .addColumn('account', 'varchar(255)', c => c.notNull())
      .addColumn('customer', 'varchar(255)')
      .addColumn('product', 'varchar(64)')
      .addColumn('price_id', 'varchar(255)')
      .addColumn('quantity', 'integer', c => c.notNull().defaultTo(1))
      .addColumn('amount', 'integer', c => c.notNull().defaultTo(0))
      .addColumn('currency', 'varchar(8)', c => c.notNull())
      .addColumn('status', 'varchar(16)', c => c.notNull())
      .addColumn('payment_intent', 'varchar(255)')
      .addColumn('created_at', 'varchar(32)', c => c.notNull())
      .execute()

    await db.schema
      .createIndex(`${table('orders')}_account`)
      .on(table('orders'))
      .columns(['account', 'product'])
      .execute()

    // A refund names the payment, not the Checkout
    await db.schema
      .createIndex(`${table('orders')}_payment`)
      .on(table('orders'))
      .column('payment_intent')
      .execute()
  },
}

interface CustomerRow {
  account: string
  customer: string
  created_at: string
}

interface EventRow {
  id: string
  created_at: string
}

/** The database with `Row` rows in its tables, as core's `pluginTable()` has it (not imported: older cores lack it) */
const rowsOf = <Row>(db: PluginDatabase) => db as unknown as PluginTable<Row>

interface SubscriptionRow {
  id: string
  account: string
  customer: string
  plan: string | null
  price_id: string | null
  status: string
  cancel_at_period_end: number
  current_period_end: string | null
  created_at: string
  updated_at: string
}

/** A subscription as the server keeps it */
export interface SubscriptionRecord {
  /** Stripe's id of it, `sub_…` */
  id: string
  account: string
  /** Stripe's id of the customer, `cus_…` */
  customer: string
  /** The plan of the options its price is, null for a price none of them has */
  plan: string | null
  /** Stripe's id of the price, `price_…` */
  price: string | null
  status: SubscriptionStatus
  cancelAtPeriodEnd: boolean
  /** ISO time the period that is paid for ends */
  currentPeriodEnd: string | null
}

function record(row: SubscriptionRow): SubscriptionRecord {
  return {
    id: row.id,
    account: row.account,
    customer: row.customer,
    plan: row.plan,
    price: row.price_id,
    status: row.status as SubscriptionStatus,
    cancelAtPeriodEnd: !!row.cancel_at_period_end,
    currentPeriodEnd: row.current_period_end,
  }
}

/** Names of the plugin's tables, from `ctx.table()` */
export type TableNames = (name: 'customers' | 'subscriptions' | 'events' | 'orders') => string

export default class StripeStore {
  private customers: string
  private subscriptions: string
  private events: string
  private orders: string

  constructor(private db: PluginDatabase, table: TableNames) {
    this.customers = table('customers')
    this.subscriptions = table('subscriptions')
    this.events = table('events')
    this.orders = table('orders')
  }

  /** The Stripe customer of an account */
  async customerOf(account: string): Promise<string | undefined> {
    const row = await rowsOf<CustomerRow>(this.db).selectFrom(this.customers).select('customer').where('account', '=', account).executeTakeFirst()
    return row?.customer
  }

  /** The account a Stripe customer is */
  async accountOf(customer: string): Promise<string | undefined> {
    const row = await rowsOf<CustomerRow>(this.db).selectFrom(this.customers).select('account').where('customer', '=', customer).executeTakeFirst()
    return row?.account
  }

  /** Make `customer` the Stripe customer of `account`, instead of the one it had */
  async setCustomer(account: string, customer: string): Promise<void> {
    const updated = await rowsOf<CustomerRow>(this.db).updateTable(this.customers).set({ customer }).where('account', '=', account).executeTakeFirst()
    if (Number(updated.numUpdatedRows) === 0) {
      await rowsOf<CustomerRow>(this.db).insertInto(this.customers).values({
        account,
        customer,
        created_at: new Date().toISOString(),
      }).execute()
    }
  }

  async forgetCustomer(account: string): Promise<void> {
    await rowsOf<CustomerRow>(this.db).deleteFrom(this.customers).where('account', '=', account).execute()
  }

  async subscription(id: string): Promise<SubscriptionRecord | undefined> {
    const row = await rowsOf<SubscriptionRow>(this.db).selectFrom(this.subscriptions).selectAll().where('id', '=', id).executeTakeFirst()
    return row && record(row)
  }

  /** The subscriptions an account has or had, the newest first. At most `limit`: the old ones are history */
  async subscriptionsOf(account: string, limit = 20): Promise<SubscriptionRecord[]> {
    const rows = await rowsOf<SubscriptionRow>(this.db).selectFrom(this.subscriptions).selectAll().where('account', '=', account).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit).execute()
    return rows.map(record)
  }

  /**
   * Every account's subscriptions, the newest first, for the admin panel: `limit` of them from `offset` on, and how
   * many there are. With `statuses`, only those in one of them
   */
  async list(limit: number, offset: number, statuses?: readonly SubscriptionStatus[]): Promise<{ subscriptions: SubscriptionRecord[], total: number }> {
    const filtered = <T extends { where(column: string, op: 'in', values: readonly string[]): T }>(query: T): T => statuses
      ? query.where('status', 'in', statuses)
      : query
    const rows = await filtered(rowsOf<SubscriptionRow>(this.db).selectFrom(this.subscriptions).selectAll()).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit).offset(offset).execute()
    const count = await filtered(rowsOf<SubscriptionRow>(this.db).selectFrom(this.subscriptions).select(eb => eb.fn.countAll().as('count'))).executeTakeFirst()
    return {
      subscriptions: rows.map(record),
      total: Number(count?.count ?? 0),
    }
  }

  /** How many subscriptions are in each status */
  async counts(): Promise<Partial<Record<SubscriptionStatus, number>>> {
    const rows = await rowsOf<SubscriptionRow>(this.db).selectFrom(this.subscriptions).select([
      'status',
      eb => eb.fn.countAll().as('count'),
    ]).groupBy('status').execute()
    return Object.fromEntries(rows.map(row => [
      row.status,
      Number(row.count),
    ]))
  }

  /** The accounts of Stripe customers, by customer */
  async accountsOf(customers: string[]): Promise<Map<string, string>> {
    const accounts = new Map<string, string>()
    const unique = [
      ...new Set(customers),
    ]
    // In parts, so a long list stays within the parameters one query may have
    for (let at = 0; at < unique.length; at += 200) {
      const rows = await rowsOf<CustomerRow>(this.db).selectFrom(this.customers).select(['account', 'customer']).where('customer', 'in', unique.slice(at, at + 200)).execute()
      for (const row of rows)
        accounts.set(row.customer, row.account)
    }
    return accounts
  }

  /** Keep what Stripe says of a subscription */
  async save(subscription: SubscriptionRecord): Promise<void> {
    const now = new Date().toISOString()
    const values = {
      account: subscription.account,
      customer: subscription.customer,
      plan: subscription.plan,
      price_id: subscription.price,
      status: subscription.status,
      cancel_at_period_end: Number(subscription.cancelAtPeriodEnd),
      current_period_end: subscription.currentPeriodEnd,
      updated_at: now,
    }
    const updated = await rowsOf<SubscriptionRow>(this.db).updateTable(this.subscriptions).set(values).where('id', '=', subscription.id).executeTakeFirst()
    if (Number(updated.numUpdatedRows) === 0)
      await rowsOf<SubscriptionRow>(this.db).insertInto(this.subscriptions).values({ id: subscription.id, ...values, created_at: now }).execute()
  }

  async order(id: string): Promise<OrderRecord | undefined> {
    const row = await rowsOf<OrderRow>(this.db).selectFrom(this.orders).selectAll().where('id', '=', id).executeTakeFirst()
    return row && order(row)
  }

  /** The order a payment was for */
  async orderOfPayment(paymentIntent: string): Promise<OrderRecord | undefined> {
    const row = await rowsOf<OrderRow>(this.db).selectFrom(this.orders).selectAll().where('payment_intent', '=', paymentIntent).executeTakeFirst()
    return row && order(row)
  }

  /** Keep an order. Call it once per Checkout: its id is the key */
  async addOrder(record: OrderRecord): Promise<void> {
    await rowsOf<OrderRow>(this.db).insertInto(this.orders).values({
      id: record.id,
      account: record.account,
      customer: record.customer,
      product: record.product,
      price_id: record.price,
      quantity: record.quantity,
      amount: record.amount,
      currency: record.currency,
      status: record.status,
      payment_intent: record.paymentIntent,
      created_at: record.createdAt,
    }).execute()
  }

  async setOrderStatus(id: string, status: OrderStatus): Promise<void> {
    await rowsOf<OrderRow>(this.db).updateTable(this.orders).set({ status }).where('id', '=', id).execute()
  }

  /** What an account bought, the newest first. At most `limit` */
  async ordersOf(account: string, limit = 200): Promise<OrderRecord[]> {
    const rows = await rowsOf<OrderRow>(this.db).selectFrom(this.orders).selectAll().where('account', '=', account).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit).execute()
    return rows.map(order)
  }

  /** How often an account bought a product and wasn't paid back, counting quantities */
  async boughtCount(account: string, product: string): Promise<number> {
    const row = await rowsOf<OrderRow>(this.db).selectFrom(this.orders).select(eb => eb.fn.sum('quantity').as('count')).where('account', '=', account).where('product', '=', product).where('status', '=', 'paid').executeTakeFirst()
    return Number((row as { count?: unknown } | undefined)?.count ?? 0)
  }

  /** Every account's orders, the newest first, for the admin panel: `limit` of them from `offset` on, and how many there are */
  async listOrders(limit: number, offset: number): Promise<{ orders: OrderRecord[], total: number }> {
    const rows = await rowsOf<OrderRow>(this.db).selectFrom(this.orders).selectAll().orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit).offset(offset).execute()
    const count = await rowsOf<OrderRow>(this.db).selectFrom(this.orders).select(eb => eb.fn.countAll().as('count')).executeTakeFirst()
    return {
      orders: rows.map(order),
      total: Number(count?.count ?? 0),
    }
  }

  /** Whether the webhook with this id was handled */
  async handled(event: string): Promise<boolean> {
    return !!await rowsOf<EventRow>(this.db).selectFrom(this.events).select('id').where('id', '=', event).executeTakeFirst()
  }

  async markHandled(event: string): Promise<void> {
    await rowsOf<EventRow>(this.db).insertInto(this.events).values({
      id: event,
      created_at: new Date().toISOString(),
    }).execute()
  }

  /** Forget the webhooks handled before `before`, an ISO time: Stripe sends one again for three days at most */
  async forgetEvents(before: string): Promise<void> {
    await rowsOf<EventRow>(this.db).deleteFrom(this.events).where('created_at', '<', before).execute()
  }

  /** Delete everything about an account, e.g. when the account is deleted. Its subscriptions at Stripe stay as they are */
  async forget(account: string): Promise<void> {
    await rowsOf<SubscriptionRow>(this.db).deleteFrom(this.subscriptions).where('account', '=', account).execute()
    await rowsOf<OrderRow>(this.db).deleteFrom(this.orders).where('account', '=', account).execute()
    await rowsOf<CustomerRow>(this.db).deleteFrom(this.customers).where('account', '=', account).execute()
  }
}
