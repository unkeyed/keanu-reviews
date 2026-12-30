import { Socket } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.ts";

/**
 * Driver-agnostic database handle. Production uses postgres.js against
 * PlanetScale Postgres; tests use PGlite (see `testDb.ts`). Repositories accept
 * this type so the same code runs in both.
 */
// biome-ignore lint/suspicious/noExplicitAny: broad base type so postgres-js and pglite drizzle instances are both assignable.
export type Db = PgDatabase<any, typeof schema>;

/**
 * A connection with no traffic either way for this long is dropped, so this is
 * also the longest a statement may run without sending a row. The slowest is the
 * daily job prune, silent for a few seconds at most. It stays well under the
 * job lease, so a stuck job fails and retries before another worker can take it.
 */
const DB_SILENCE_LIMIT_MS = 30_000;

/**
 * When packets vanish without a reset, the kernel retransmits a query for about
 * 15 minutes before it reports an error. `emit` is overridden rather than
 * listening for "timeout" because postgres.js removes every listener from the
 * socket when it upgrades to TLS. TLS traffic still counts as activity here.
 */
class SilenceLimitedSocket extends Socket {
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (event === "timeout") this.destroy();
    return super.emit(event, ...args);
  }
}

/**
 * If the connection goes away inside a transaction, postgres.js still sends
 * `rollback` down it, which throws outside any promise and ends the process.
 * `begin` has already rejected by then, so leave the callback pending instead.
 */
function skipRollbackOnceClosed(sql: postgres.Sql): void {
  const begin = sql.begin.bind(sql) as (
    work: (tx: postgres.TransactionSql) => Promise<unknown>,
  ) => Promise<unknown>;
  const guarded: typeof begin = (work) => {
    let closed = false;
    const result = begin((tx) =>
      work(tx).catch(async (err) => {
        await nextTurn();
        if (closed) await new Promise(() => {});
        throw err;
      }),
    );
    result.catch(() => {
      closed = true;
    });
    return result;
  };
  sql.begin = guarded as typeof sql.begin;
}

interface SocketTarget {
  host: string[];
  port: number[];
  path: string | false;
}

export function createDb(
  databaseUrl: string,
  silenceLimitMs = DB_SILENCE_LIMIT_MS,
): { db: Db; close: () => Promise<void> } {
  let attempts = 0;
  // postgres.js takes this socket as already connected and writes at once; Node
  // holds the bytes until it is, and connect_timeout still covers the wait.
  const openSocket = ({ host, port, path }: SocketTarget) => {
    const socket = new SilenceLimitedSocket().setTimeout(silenceLimitMs);
    if (path) return socket.connect(path);
    const next = attempts++ % host.length;
    // postgres.js reads `host` for the TLS server name.
    return Object.assign(socket, { host: host[next] }).connect(
      port[next] as number,
      host[next] as string,
    );
  };
  // PgBouncer-style poolers reject statement_timeout as a startup parameter.
  // Set it on the role instead.
  const options = {
    max: 10,
    connect_timeout: 10,
    // Retires an idle connection before the silence limit cuts it. postgres.js takes it out of the
    // pool first, so no query is sent on it. A cut one stays in the pool until its close is noticed.
    idle_timeout: (silenceLimitMs * 2) / 3 / 1000,
    socket: openSocket,
  };
  const sql = postgres(databaseUrl, options as postgres.Options<Record<string, never>>);
  skipRollbackOnceClosed(sql);
  const db = drizzle(sql, { schema }) as unknown as Db;
  return { db, close: () => sql.end({ timeout: 5 }) };
}
