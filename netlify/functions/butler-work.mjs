// Runs the filing queue in a fresh invocation, so long batches don't hit the time limit.
import { keys, useRequestOrigin } from "../butler/config.mjs";
import { workThenChain } from "../butler/worker.mjs";

export default async (req, context) => {
  useRequestOrigin(req);
  if (req.headers.get("x-butler-key") !== keys.worker) return new Response("Not allowed", { status: 401 });
  const depth = Number(req.headers.get("x-butler-depth") ?? 0) || 0;
  context.waitUntil(workThenChain(depth));
  return new Response("working", { status: 202 });
};

export const config = { path: "/api/butler/work", method: "POST" };
