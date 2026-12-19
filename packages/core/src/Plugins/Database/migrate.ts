import type { Kysely } from 'kysely'
import { migrationsTableName, tableName } from './tables'

/**
 * Only types are imported from kysely: the engine works with the instance a database plugin gives it,
 * so a game without one doesn't need kysely installed.
 */

/**
 * The server's database as plugins see it. Plugin tables get their names at runtime (`table('mutes')`), so
 * the engine has no schema for them: any table and column name type checks, and rows come back as
 * `Record<string, unknown>`. Describe a row with its own type where it is read.
 */
export type PluginDatabase = Kysely<Record<string, Record<string, unknown>>>

/** The database with every table's rows typed as `Row`: see `pluginTable()` */
export type PluginTable<Row> = Kysely<Record<string, Row>>

/**
 * The database seen by code that reads and writes one kind of table, so its queries and the rows they return
 * are checked against `Row`: `pluginTable<MuteRow>(ctx.db).selectFrom(table('mutes')).selectAll()`.
 * A view, not a check: describe the columns as the plugin's migrations made them.
 */
export function pluginTable<Row>(db: PluginDatabase): PluginTable<Row> {
  // Kysely's type parameter is only what queries are checked against; the instance is the same
  return db as unknown as PluginTable<Row>
}

export interface MigrationTools {
  /** The plugin's name for one of its tables, e.g. `table('mutes')` → `chat_mutes` */
  table(name: string): string
}

export interface PluginMigration {
  /** Change the schema. Runs in a transaction where the database allows it (not on MySQL) */
  up(db: PluginDatabase, tools: MigrationTools): Promise<void>
}

/**
 * Run the migrations of one plugin that haven't run yet, in the order of their names, and return their names.
 * Each one runs in a transaction together with recording it, so a migration that fails is neither half done
 * nor recorded, and is tried again next time. The migrations before it stay applied.
 */
export async function runPluginMigrations(db: PluginDatabase, pkg: string, migrations: Record<string, PluginMigration>): Promise<string[]> {
  const table = migrationsTableName(pkg)
  const tools: MigrationTools = {
    table: name => tableName(pkg, name),
  }

  await db.schema
    .createTable(table)
    .ifNotExists()
    .addColumn('name', 'varchar(255)', column => column.primaryKey())
    .addColumn('executed_at', 'varchar(32)', column => column.notNull())
    .execute()

  const executed = new Set((await db.selectFrom(table).select('name').execute()).map(row => row.name as string))
  const applied: string[] = []

  for (const name of Object.keys(migrations).sort()) {
    if (executed.has(name))
      continue

    const migration = migrations[name]
    if (typeof migration?.up !== 'function')
      throw new TypeError(`Migration ${name} has no up()`)

    try {
      await db.transaction().execute(async (trx) => {
        await migration.up(trx, tools)
        await trx.insertInto(table).values({
          name,
          executed_at: new Date().toISOString(),
        }).execute()
      })
    }
    catch (err) {
      throw Object.assign(new Error(`Migration ${name} failed: ${(err as Error).message}`), { cause: err })
    }

    applied.push(name)
  }

  return applied
}

export function hasMigrations(plugin: { migrations?: Record<string, PluginMigration> }): boolean {
  return !!plugin.migrations && Object.keys(plugin.migrations).length > 0
}
