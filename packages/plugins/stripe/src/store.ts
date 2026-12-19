import type { PluginMigration } from '@mavonengine/core/Plugins/types'
import type { Kysely } from 'kysely'
import type { SubscriptionStatus } from './protocol'

/*
 * Three tables:
 * - `customers`: the Stripe customer of an account, one each. Made the first time the account goes to pay
 * - `subscriptions`: what Stripe last said of every subscription of those customers, by Stripe's id. Stripe is where
 *   they are kept: this is a copy to answer from without asking Stripe
 * - `events`: the ids of the webhooks that were handled, so one Stripe sends twice is handled once
 *
 * Times are ISO strings, which sort like the times they are on every database.
 */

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
        .addColumn('price', 'varchar(255)')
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

interface SubscriptionRow {
  id: string
  account: string
  customer: string
  plan: string | null
  price: string | null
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
    price: row.price,
    status: row.status as SubscriptionStatus,
    cancelAtPeriodEnd: !!row.cancel_at_period_end,
    currentPeriodEnd: row.current_period_end,
  }
}

/** Names of the plugin's tables, from `ctx.table()` */
export type TableNames = (name: 'customers' | 'subscriptions' | 'events') => string

export default class StripeStore {
  private customers: string
  private subscriptions: string
  private events: string

  constructor(private db: Kysely<any>, table: TableNames) {
    this.customers = table('customers')
    this.subscriptions = table('subscriptions')
    this.events = table('events')
  }

  /** The Stripe customer of an account */
  async customerOf(account: string): Promise<string | undefined> {
    const row = await this.db.selectFrom(this.customers).select('customer').where('account', '=', account).executeTakeFirst()
    return (row as { customer: string } | undefined)?.customer
  }

  /** The account a Stripe customer is */
  async accountOf(customer: string): Promise<string | undefined> {
    const row = await this.db.selectFrom(this.customers).select('account').where('customer', '=', customer).executeTakeFirst()
    return (row as { account: string } | undefined)?.account
  }

  /** Make `customer` the Stripe customer of `account`, instead of the one it had */
  async setCustomer(account: string, customer: string): Promise<void> {
    const updated = await this.db.updateTable(this.customers).set({ customer }).where('account', '=', account).executeTakeFirst()
    if (Number(updated.numUpdatedRows) === 0) {
      await this.db.insertInto(this.customers).values({
        account,
        customer,
        created_at: new Date().toISOString(),
      }).execute()
    }
  }

  async forgetCustomer(account: string): Promise<void> {
    await this.db.deleteFrom(this.customers).where('account', '=', account).execute()
  }

  async subscription(id: string): Promise<SubscriptionRecord | undefined> {
    const row = await this.db.selectFrom(this.subscriptions).selectAll().where('id', '=', id).executeTakeFirst()
    return row && record(row as SubscriptionRow)
  }

  /** The subscriptions an account has or had, the newest first. At most `limit`: the old ones are history */
  async subscriptionsOf(account: string, limit = 20): Promise<SubscriptionRecord[]> {
    const rows = await this.db.selectFrom(this.subscriptions).selectAll().where('account', '=', account).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit).execute()
    return (rows as SubscriptionRow[]).map(record)
  }

  /** Keep what Stripe says of a subscription */
  async save(subscription: SubscriptionRecord): Promise<void> {
    const now = new Date().toISOString()
    const values = {
      account: subscription.account,
      customer: subscription.customer,
      plan: subscription.plan,
      price: subscription.price,
      status: subscription.status,
      cancel_at_period_end: Number(subscription.cancelAtPeriodEnd),
      current_period_end: subscription.currentPeriodEnd,
      updated_at: now,
    }
    const updated = await this.db.updateTable(this.subscriptions).set(values).where('id', '=', subscription.id).executeTakeFirst()
    if (Number(updated.numUpdatedRows) === 0)
      await this.db.insertInto(this.subscriptions).values({ id: subscription.id, ...values, created_at: now }).execute()
  }

  /** Whether the webhook with this id was handled */
  async handled(event: string): Promise<boolean> {
    return !!await this.db.selectFrom(this.events).select('id').where('id', '=', event).executeTakeFirst()
  }

  async markHandled(event: string): Promise<void> {
    await this.db.insertInto(this.events).values({
      id: event,
      created_at: new Date().toISOString(),
    }).execute()
  }

  /** Forget the webhooks handled before `before`, an ISO time: Stripe sends one again for three days at most */
  async forgetEvents(before: string): Promise<void> {
    await this.db.deleteFrom(this.events).where('created_at', '<', before).execute()
  }

  /** Delete everything about an account, e.g. when the account is deleted. Its subscriptions at Stripe stay as they are */
  async forget(account: string): Promise<void> {
    await this.db.deleteFrom(this.subscriptions).where('account', '=', account).execute()
    await this.db.deleteFrom(this.customers).where('account', '=', account).execute()
  }
}
