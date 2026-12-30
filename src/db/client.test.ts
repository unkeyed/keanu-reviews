import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "./client.ts";

const LIMIT_MS = 300;
const PASSWORD = "hunter2";
const SSL_REQUEST = 80877103;

const message = (type: string, body: Buffer | string = "") => {
  const payload = Buffer.from(body as string);
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([head, payload]);
};
const READY = message("Z", "I");
const REPLIES: Record<string, Buffer> = {
  Q: Buffer.concat([message("C", "SELECT 0\0"), READY]),
  P: message("1"),
  D: message("n"),
  B: message("2"),
  E: message("C", "SELECT 0\0"),
  S: READY,
};

interface FakePostgres {
  url: string;
  sockets: Socket[];
  received: () => string;
  /** Milliseconds before each reply; Infinity accepts bytes and never answers. */
  replyAfterMs: number;
}

let server: Server | undefined;
let sockets: Socket[] = [];

/** Speaks just enough of the wire protocol to log in and answer every statement with no rows. */
async function fakePostgres(): Promise<FakePostgres> {
  sockets = [];
  let received = "";
  const fake: FakePostgres = { url: "", sockets, received: () => received, replyAfterMs: 0 };
  const listener = createServer((socket) => {
    fake.sockets.push(socket);
    let started = false;
    let pending = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", async (data) => {
      received += data.toString();
      pending = Buffer.concat([pending, data]);
      const replies: Buffer[] = [];
      while (pending.length >= 5) {
        const size = started ? pending.readInt32BE(1) + 1 : pending.readInt32BE(0);
        if (pending.length < size) break;
        if (started) replies.push(REPLIES[String.fromCharCode(pending[0] ?? 0)] ?? Buffer.alloc(0));
        else if (pending.readInt32BE(4) === SSL_REQUEST) replies.push(Buffer.from("S"));
        else {
          started = true;
          replies.push(message("R", Buffer.alloc(4)), READY);
        }
        pending = pending.subarray(size);
      }
      if (!Number.isFinite(fake.replyAfterMs)) return;
      if (fake.replyAfterMs > 0) await sleep(fake.replyAfterMs);
      if (!socket.destroyed) socket.write(Buffer.concat(replies));
    });
  });
  server = listener;
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const { port } = listener.address() as AddressInfo;
  fake.url = `postgres://keanu:${PASSWORD}@127.0.0.1:${port}/app`;
  return fake;
}

const connect = (url: string) => createDb(url, LIMIT_MS).db;

// Ends the pool from the server side: a graceful close waits 5 s for a dead connection.
afterEach(() => {
  server?.close();
  for (const socket of sockets) socket.destroy();
});

describe("createDb silence limit", () => {
  it("fails a query on a silent connection, then reconnects for the next one", async () => {
    const fake = await fakePostgres();
    const db = connect(fake.url);
    await db.execute("select 1");

    fake.replyAfterMs = Number.POSITIVE_INFINITY;
    const error = await db.execute("select 1").then(
      () => undefined,
      (err) => err,
    );
    expect(error?.cause).toMatchObject({ code: "CONNECTION_CLOSED" });
    expect(`${error.message} ${error.stack} ${error.cause.stack}`).not.toContain(PASSWORD);

    fake.replyAfterMs = 0;
    await db.execute("select 1");
    expect(fake.sockets).toHaveLength(2);
  });

  it("fails a transaction on a silent connection without ending the process", async () => {
    const fake = await fakePostgres();
    const db = connect(fake.url);
    const uncaught = vi.fn();
    process.once("uncaughtException", uncaught);
    try {
      await expect(
        db.transaction(async (tx) => {
          fake.replyAfterMs = Number.POSITIVE_INFINITY;
          await tx.execute("select 1");
        }),
      ).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
      await sleep(20);
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
    }
    fake.replyAfterMs = 0;
    await db.execute("select 1");
  });

  it("still rolls back a transaction that fails for another reason", async () => {
    const fake = await fakePostgres();
    const db = connect(fake.url);
    await expect(
      db.transaction(async () => {
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    expect(fake.received()).toContain("rollback");
  });

  it("leaves a query that answers within the limit alone", async () => {
    const fake = await fakePostgres();
    const db = connect(fake.url);
    await db.execute("select 1");

    fake.replyAfterMs = LIMIT_MS * 0.6;
    for (let i = 0; i < 3; i++) await db.execute("select 1");
    expect(fake.sockets).toHaveLength(1);
  });

  it("never fails a query sent just as its idle connection runs out", async () => {
    const fake = await fakePostgres();
    const failures: unknown[] = [];
    const idleTimes = [LIMIT_MS * (2 / 3), LIMIT_MS].flatMap((ms) => [ms - 1, ms, ms + 1]);
    await Promise.all(
      idleTimes.flatMap((ms) =>
        Array.from({ length: 10 }, async () => {
          const db = connect(fake.url);
          for (let round = 0; round < 4; round++) {
            await db.execute("select 1").catch((err) => failures.push(err.cause));
            await sleep(ms);
          }
        }),
      ),
    );
    expect(failures).toEqual([]);
  });

  it("still applies after postgres.js strips the socket's listeners to start TLS", async () => {
    const fake = await fakePostgres();
    const db = connect(`${fake.url}?sslmode=require`);
    // The server agrees to TLS, then never answers the handshake.
    const query = db.execute("select 1").catch(() => {});
    await expect.poll(() => fake.sockets.length, { interval: 5 }).toBe(1);
    await expect
      .poll(() => (fake.sockets[0]?.bytesRead ?? 0) > 8, { interval: 5, timeout: LIMIT_MS })
      .toBe(true);
    fake.replyAfterMs = Number.POSITIVE_INFINITY;
    await expect.poll(() => fake.sockets[0]?.destroyed, { timeout: LIMIT_MS * 5 }).toBe(true);
    server?.close();
    for (const socket of sockets) socket.destroy();
    await query;
  });
});
