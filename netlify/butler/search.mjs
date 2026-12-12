// Simple ranked search over the index: every word must match somewhere.
const norm = (s) => (s ?? "").toString().toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");

export function search(entries, query) {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) return entries;
  const scored = [];
  for (const e of entries) {
    const fields = [[e.title, 5], [(e.tags ?? []).join(" "), 4], [e.why, 3], [e.merchant, 3], [e.host, 2], [e.summary, 1], [e.url, 1], [e.kind, 2]];
    let score = 0;
    let all = true;
    for (const w of words) {
      let best = 0;
      for (const [f, weight] of fields) if (norm(f).includes(w)) best = Math.max(best, weight);
      if (!best) { all = false; break; }
      score += best;
    }
    if (all) scored.push([score, e]);
  }
  return scored.sort((a, b) => b[0] - a[0] || (a[1].id < b[1].id ? 1 : -1)).map(([, e]) => e);
}
