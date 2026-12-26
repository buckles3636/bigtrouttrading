import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
export function coalescedCache<T>(ttl: number, read: () => Promise<T>) {
  let cached: { at: number; value: T } | undefined,
    pending: Promise<T> | undefined,
    generation = 0;
  return {
    clear() {
      generation++;
      cached = undefined;
      pending = undefined;
    },
    async get(): Promise<T> {
      if (cached && Date.now() - cached.at < ttl) return cached.value;
      if (pending) return pending;
      const started = generation;
      const job = read()
        .then((value) => {
          if (generation === started) cached = { at: Date.now(), value };
          return value;
        })
        .finally(() => {
          if (pending === job) pending = undefined;
        });
      pending = job;
      return job;
    },
  };
}
export function conditionalJSON(
  req: FastifyRequest,
  reply: FastifyReply,
  data: Record<string, unknown>,
) {
  const { serverTime, ...stable } = data;
  const etag = '"' + createHash('sha256').update(JSON.stringify(stable)).digest('base64url') + '"';
  reply.header('ETag', etag);
  if (req.headers['if-none-match'] === etag) return reply.code(304).send();
  return { ...stable, serverTime };
}
