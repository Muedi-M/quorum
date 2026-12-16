import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export function openDb(path = process.env.QUORUM_DB ?? 'data/quorum.db') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(readFileSync(`${here}/schema.sql`, 'utf8'));
  const stmtCache = new Map();
  const prep = (sql) => {
    let s = stmtCache.get(sql);
    if (!s) stmtCache.set(sql, (s = db.prepare(sql)));
    return s;
  };
  let depth = 0;
  return {
    raw: db,
    get: (sql, ...p) => prep(sql).get(...p),
    all: (sql, ...p) => prep(sql).all(...p),
    run: (sql, ...p) => prep(sql).run(...p),
    /** Re-entrant tx; outermost level uses BEGIN IMMEDIATE (write lock up front -> no upgrade deadlocks). */
    tx(fn) {
      if (depth > 0) { depth++; try { return fn(); } finally { depth--; } }
      db.exec('BEGIN IMMEDIATE'); depth = 1;
      try { const r = fn(); db.exec('COMMIT'); return r; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
      finally { depth = 0; }
    },
    close: () => db.close(),
  };
}

export const J = {
  parse: (s, d = null) => (s == null ? d : JSON.parse(s)),
  str: (v) => JSON.stringify(v ?? null),
};
