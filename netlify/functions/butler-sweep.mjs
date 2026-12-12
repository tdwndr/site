// Every ten minutes: check the index is complete, then file anything that was saved but not filed (for example if the
// AI service was briefly unavailable).
import { work } from "../butler/worker.mjs";
import { reconcileIndex } from "../butler/store.mjs";

export default async () => {
  const fixed = await reconcileIndex().catch((e) => console.error("Reconcile failed", e));
  if (fixed?.added || fixed?.removed) console.log(`Index repaired: ${fixed.added} added, ${fixed.removed} removed.`);
  const { done, remaining } = await work({ budgetMs: 22_000 });
  if (done || remaining) console.log(`Sweep filed ${done}, ${remaining} left.`);
};

export const config = { schedule: "*/10 * * * *" };
