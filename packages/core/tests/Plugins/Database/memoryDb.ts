import type { PluginDatabase } from '../../../src/Plugins/Database/migrate'
import { DatabaseSync } from 'node:sqlite'
import { Kysely, SqliteDialect } from 'kysely'

/** A Kysely on an in-memory node:sqlite database, the way @mavonengine/sqlite builds one */
export function memoryDb(): PluginDatabase {
  const raw = new DatabaseSync(':memory:')
  return new Kysely({
    dialect: new SqliteDialect({
      database: {
        close: () => raw.close(),
        prepare(sql) {
          const statement = raw.prepare(sql)
          return {
            reader: statement.columns().length > 0,
            all: parameters => statement.all(...(parameters as never[])),
            run: parameters => statement.run(...(parameters as never[])),
            iterate: parameters => statement.iterate(...(parameters as never[])),
          }
        },
      },
    }),
  })
}
