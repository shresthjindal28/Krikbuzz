import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

function remoteQueries(executor) {
  return {
    async all(sql, ...args) {
      return (await executor.execute({ sql, args })).rows
    },
    async get(sql, ...args) {
      return (await executor.execute({ sql, args })).rows[0]
    },
    async run(sql, ...args) {
      const { rowsAffected, lastInsertRowid } = await executor.execute({ sql, args })
      return { changes: rowsAffected, lastInsertRowid }
    },
  }
}

export async function openDatabase(env, path) {
  if (env.TURSO_DATABASE_URL || env.VERCEL) {
    if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) {
      throw new Error('Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN to connect the database.')
    }
    const { createClient } = await import('@libsql/client/web')
    const client = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN })
    return {
      ...remoteQueries(client),
      remote: true,
      async schema(sql) {
        await client.executeMultiple(sql)
      },
      async transaction(fn, mode = 'write') {
        const transaction = await client.transaction(mode)
        try {
          const result = await fn(remoteQueries(transaction))
          await transaction.commit()
          return result
        } finally {
          transaction.close()
        }
      },
      close: () => client.close(),
    }
  }

  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const { DatabaseSync } = await import('node:sqlite')
  const sqlite = new DatabaseSync(path)
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;')
  const inline = {
    all: (sql, ...args) => sqlite.prepare(sql).all(...args),
    get: (sql, ...args) => sqlite.prepare(sql).get(...args),
    run: (sql, ...args) => sqlite.prepare(sql).run(...args),
  }
  let tail = Promise.resolve()
  function serialize(fn) {
    const task = tail.then(fn)
    tail = task.catch(() => {})
    return task
  }
  return {
    all: (...args) => serialize(() => inline.all(...args)),
    get: (...args) => serialize(() => inline.get(...args)),
    run: (...args) => serialize(() => inline.run(...args)),
    schema: (sql) => serialize(() => sqlite.exec(sql)),
    transaction(fn, mode = 'write') {
      return serialize(async () => {
        sqlite.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN')
        try {
          const result = await fn(inline)
          sqlite.exec('COMMIT')
          return result
        } catch (error) {
          sqlite.exec('ROLLBACK')
          throw error
        }
      })
    },
    close: () => serialize(() => sqlite.close()),
  }
}
