import { MailculvertError } from '../errors.js';
import type { Store } from './store.js';

export interface TableOptions {
  /** `mailculvert_state` without one. */
  table?: string | undefined;
}

/** What is used of a `Pool` of `pg`. */
export interface PostgresPool {
  query(text: string, values?: any[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

/** What is used of a pool of `mysql2/promise`. */
export interface MysqlPool {
  query(sql: string, values?: any): Promise<[any, any]>;
}

/** The statements of one database. Each is a transaction of its own. */
interface Dialect {
  create: string;
  select: string;
  insert: string;
  update: string;
  rows(sql: string, values: unknown[]): Promise<{ value: string; version: number | string | bigint }[]>;
  /** Fails when what is written would not last. */
  check?(): Promise<void>;
  /** How many rows it changed. */
  change(sql: string, values: unknown[]): Promise<number>;
}

function tableName(options: TableOptions): string {
  const { table = 'mailculvert_state' } = options;
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(table)) {
    throw new MailculvertError(
      'invalid_config',
      '"table" is not a letter or _ followed by at most 62 letters, digits or _',
    );
  }
  return table;
}

function sqlStore(dialect: Dialect): Store {
  let ready: Promise<void> | undefined;
  /** An application whose user may not create tables can create it beforehand. */
  const open = async () => {
    await dialect.check?.();
    const exists = () => dialect.rows(dialect.select, ['']);
    try {
      await exists();
    } catch {
      // Two processes can create it at once, and one of them gets an error although the table is there.
      await dialect.change(dialect.create, []).catch(async (error: unknown) => {
        await exists().catch(() => {
          throw error;
        });
      });
    }
  };
  const opened = () => {
    ready ??= open().catch((error: unknown) => {
      ready = undefined;
      throw error;
    });
    return ready;
  };
  return {
    async load(key) {
      await opened();
      const [row] = await dialect.rows(dialect.select, [key]);
      return row ? { value: row.value, version: Number(row.version) } : null;
    },
    async save(key, value, expectedVersion) {
      await opened();
      const changed =
        expectedVersion === 0
          ? await dialect.change(dialect.insert, [key, value])
          : await dialect.change(dialect.update, [value, key, expectedVersion]);
      return changed === 1;
    },
  };
}

/** `pool` is a `Pool` of `pg`, or anything with its `query`. */
export function postgresStore(pool: PostgresPool, options: TableOptions = {}): Store {
  const table = `"${tableName(options)}"`;
  return sqlStore({
    create: `CREATE TABLE IF NOT EXISTS ${table} (id VARCHAR(255) PRIMARY KEY, version BIGINT NOT NULL, value TEXT NOT NULL)`,
    select: `SELECT version, value FROM ${table} WHERE id = $1`,
    insert: `INSERT INTO ${table} (id, version, value) VALUES ($1, 1, $2) ON CONFLICT DO NOTHING`,
    update: `UPDATE ${table} SET version = version + 1, value = $1 WHERE id = $2 AND version = $3`,
    rows: async (sql, values) => (await pool.query(sql, values)).rows,
    change: async (sql, values) => {
      try {
        return (await pool.query(sql, values)).rowCount ?? 0;
      } catch (error) {
        // With `serializable` as the default of the database, this is how it says that somebody else was faster.
        if ((error as { code?: unknown } | null)?.code === '40001') return 0;
        throw error;
      }
    },
  });
}

/** `pool` is a pool of `mysql2/promise`. */
export function mysqlStore(pool: MysqlPool, options: TableOptions = {}): Store {
  const table = `\`${tableName(options)}\``;
  return sqlStore({
    // The usual collations take `a` and `A` for one key.
    create: `CREATE TABLE IF NOT EXISTS ${table} (id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY, version BIGINT NOT NULL, value LONGTEXT CHARACTER SET utf8mb4 NOT NULL)`,
    select: `SELECT version, value FROM ${table} WHERE id = ?`,
    insert: `INSERT IGNORE INTO ${table} (id, version, value) VALUES (?, 1, ?)`,
    update: `UPDATE ${table} SET version = version + 1, value = ? WHERE id = ? AND version = ?`,
    check: async () => {
      const [rows] = await pool.query('SELECT @@autocommit AS autocommit');
      if (Number(rows[0]?.autocommit) === 0) throw new Error('autocommit is off in this pool: the counts would be lost');
    },
    rows: async (sql, values) => (await pool.query(sql, values))[0],
    change: async (sql, values) => (await pool.query(sql, values))[0].affectedRows,
  });
}

/** A file of the SQLite that is built into Node. Its directory must exist. */
export function sqliteStore(path: string, options: TableOptions = {}): Store {
  const table = `"${tableName(options)}"`;
  // Loaded only here, because Node 22 prints a warning about it.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const database = new DatabaseSync(path);
  // How long a statement waits for another process.
  database.exec('PRAGMA busy_timeout = 5000');
  type Values = (string | number)[];
  return sqlStore({
    create: `CREATE TABLE IF NOT EXISTS ${table} (id VARCHAR(255) PRIMARY KEY, version BIGINT NOT NULL, value TEXT NOT NULL)`,
    select: `SELECT version, value FROM ${table} WHERE id = ?`,
    insert: `INSERT INTO ${table} (id, version, value) VALUES (?, 1, ?) ON CONFLICT DO NOTHING`,
    update: `UPDATE ${table} SET version = version + 1, value = ? WHERE id = ? AND version = ?`,
    rows: async (sql, values) =>
      database.prepare(sql).all(...(values as Values)) as { value: string; version: number }[],
    change: async (sql, values) => Number(database.prepare(sql).run(...(values as Values)).changes),
  });
}
