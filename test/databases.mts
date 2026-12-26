/** The stores under test. Postgres and MySQL run where these variables point; without them their tests are skipped. */

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { fileStore, memoryStore, mysqlStore, postgresStore, sqliteStore, type Store } from 'mailculvert';
import mysql from 'mysql2/promise';
// @ts-expect-error `pg` brings no types.
import pg from 'pg';

export const POSTGRES_URL = process.env.POSTGRES_URL;
export const MYSQL_URL = process.env.MYSQL_URL;

/** Where a store is, so that a child process can open the same one. */
export interface Place {
  kind: 'memory' | 'file' | 'sqlite' | 'postgres' | 'mysql';
  at: string;
}

export function open({ kind, at }: Place): { store: Store; close: () => Promise<void> } {
  const nothing = async () => {};
  switch (kind) {
    case 'memory':
      return { store: memoryStore(), close: nothing };
    case 'file':
      return { store: fileStore(join(at, 'state')), close: nothing };
    case 'sqlite':
      return { store: sqliteStore(join(at, 'state.db')), close: nothing };
    case 'postgres': {
      const pool = new pg.Pool({ connectionString: POSTGRES_URL, max: 4 });
      return { store: postgresStore(pool, { table: at }), close: () => pool.end() };
    }
    case 'mysql': {
      // The test server is on this machine and has no certificate.
      const pool = mysql.createPool({ uri: MYSQL_URL!, connectionLimit: 4, allowPublicKeyRetrieval: true });
      return { store: mysqlStore(pool, { table: at }), close: () => pool.end() };
    }
  }
}

/** Every kind of store that other processes can open, each in a new place. */
export function shared(directory: () => string): { place: Place; skip: string | false }[] {
  const table = `t_${randomBytes(6).toString('hex')}`;
  return [
    { place: { kind: 'file', at: directory() }, skip: false },
    { place: { kind: 'sqlite', at: directory() }, skip: false },
    { place: { kind: 'postgres', at: table }, skip: POSTGRES_URL ? false : 'POSTGRES_URL is not set' },
    { place: { kind: 'mysql', at: table }, skip: MYSQL_URL ? false : 'MYSQL_URL is not set' },
  ];
}
