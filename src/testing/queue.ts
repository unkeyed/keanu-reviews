import { eq } from "drizzle-orm";
import { type Db, type JobRow, jobs } from "#db";
import { type JobInput, type createWorker, enqueueDeliveryJob } from "#queue";

export async function enqueueTestJob(db: Db, input: JobInput): Promise<JobRow> {
  const result = await enqueueDeliveryJob(db, input);
  if (!result.isNew) throw new Error(`delivery ${input.deliveryId} was already enqueued`);
  const [job] = await db.select().from(jobs).where(eq(jobs.id, input.deliveryId));
  if (!job) throw new Error(`missing job for delivery ${input.deliveryId}`);
  return job;
}

type Worker = ReturnType<typeof createWorker>;

export async function tick(worker: Worker): Promise<boolean> {
  const claimed = await worker.claim();
  if (!claimed) return false;
  await claimed.settled;
  return true;
}

export async function drainQueue(worker: Worker): Promise<number> {
  let n = 0;
  while (await tick(worker)) n += 1;
  return n;
}
