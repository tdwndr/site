// Visual views in Notion: galleries with covers, a board by area, a map of places, a
// calendar of what's coming up, and an overview on the home page. All of this is best
// effort: if Notion refuses a view, capture and filing carry on as normal.
import { config, KIND_LABELS } from "./config.mjs";
import { COLLECTION_STATUS, COLLECTIONS, ensureDatabases, INFERENCE, ITEMS, notion, PROFILE, STATUS, SUGGESTION_STATUS, SUGGESTIONS, text } from "./notion.mjs";

export const OVERVIEW_HEADING = "Overview";
export const TO_FILE_HEADING = "To file";

// The properties each kind of card shows. Source says where each item came from.
const CARDS = {
  Gallery: ["Category", "Source", "Collection", "Sent"],
  "By area": ["Category", "Source", "Collection"],
  "New this week": ["Category", "Source", "Collection"],
  Items: ["Category", "Source", "Sent"],
};

const ids = (properties, names) => names.filter((n) => properties[n]?.id).map((n) => ({ property_id: properties[n].id, visible: true }));

function itemViews(p) {
  const views = [
    { name: "Gallery", type: "gallery", sorts: [{ property: "Sent", direction: "descending" }],
      configuration: { type: "gallery", cover: { type: "page_cover" }, cover_size: "medium", cover_aspect: "cover", properties: ids(p, CARDS.Gallery) } },
    { name: "By area", type: "board", sorts: [{ property: "Sent", direction: "descending" }], needs: ["Area"],
      configuration: { type: "board", group_by: { type: "select", property_id: p.Area?.id, sort: { type: "manual" }, hide_empty_groups: false }, cover: { type: "page_cover" }, cover_size: "small", properties: ids(p, CARDS["By area"]) } },
    { name: "Places", type: "map", needs: ["Place"],
      configuration: { type: "map", map_by: p.Place?.id, height: "large", properties: ids(p, ["Category", "Summary"]) } },
    { name: "Coming up", type: "calendar", filter: { property: "Due", date: { is_not_empty: true } },
      configuration: { type: "calendar", date_property_id: p.Due?.id, view_range: "month", properties: ids(p, ["Category"]) } },
    // Everything, on the day it was saved.
    { name: "Saved", type: "calendar",
      configuration: { type: "calendar", date_property_id: p.Sent?.id, view_range: "month", properties: ids(p, ["Category", "Source"]) } },
    { name: "To do", type: "list", needs: ["Next step"], sorts: [{ property: "Due", direction: "ascending" }],
      filter: OPEN_FILTERS["To do"],
      configuration: { type: "list", properties: ids(p, ["Next step", "Due"]) } },
    { name: "On offer", type: "gallery", needs: ["Offer"], sorts: [{ property: "Due", direction: "ascending" }],
      filter: OPEN_FILTERS["On offer"],
      configuration: { type: "gallery", cover: { type: "page_cover" }, cover_size: "medium", cover_aspect: "cover", properties: ids(p, ["Offer", "Due", "Source"]) } },
    { name: "To file", type: "gallery", sorts: [{ property: "Sent", direction: "descending" }],
      filter: { property: "Status", select: { equals: STATUS.toFile } },
      configuration: { type: "gallery", cover: { type: "page_cover" }, cover_size: "small", cover_aspect: "cover", properties: ids(p, ["Source", "Comment", "Sent"]) } },
    { name: "To read", type: "list", sorts: [{ property: "Sent", direction: "descending" }],
      filter: { and: [{ property: "Category", select: { equals: KIND_LABELS.read } }, { property: "Status", select: { equals: STATUS.inbox } }] },
      configuration: { type: "list", properties: ids(p, ["Summary", "Sent"]) } },
    { name: "Archived", type: "table", needs: ["Archived because"], sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
      filter: { property: "Status", select: { equals: STATUS.archived } },
      configuration: { type: "table", properties: ids(p, ["Name", "Category", "Archived because", "Sent"]) } },
    { name: "Receipts", type: "table", sorts: [{ property: "Sent", direction: "descending" }],
      filter: { property: "Category", select: { equals: KIND_LABELS.receipt } },
      configuration: { type: "table", properties: ids(p, ["Name", "Amount", "Currency", "Sent", "Area"]) } },
  ];
  return views.filter((v) => (v.needs ?? []).every((n) => p[n]));
}

// Views that leave out what's done with. Views made before archiving only left out Done,
// so refreshFilters brings them up to date.
const closed = [{ property: "Status", select: { does_not_equal: STATUS.done } }, { property: "Status", select: { does_not_equal: STATUS.archived } }];
const OPEN_FILTERS = {
  "To do": { and: [{ property: "Next step", rich_text: { is_not_empty: true } }, ...closed] },
  "On offer": { and: [{ property: "Offer", rich_text: { is_not_empty: true } }, ...closed] },
};

// The profile: what's current, by kind, with the evidence a click away.
function profileViews(p) {
  const live = { or: [{ property: "Status", select: { equals: INFERENCE.current } }, { property: "Status", select: { equals: INFERENCE.confirmed } }] };
  return [
    { name: "Current", type: "table", filter: live, sorts: [{ property: "Last seen", direction: "descending" }],
      configuration: { type: "table", properties: ids(p, ["Inference", "Kind", "Confidence", "Basis", "Evidence", "Last seen", "Your correction"]) } },
    { name: "By kind", type: "board", filter: live,
      configuration: { type: "board", group_by: { type: "select", property_id: p.Kind?.id, sort: { type: "manual" }, hide_empty_groups: true }, properties: ids(p, ["Confidence", "Basis"]) } },
    { name: "Everything", type: "table", sorts: [{ property: "Status", direction: "ascending" }],
      configuration: { type: "table", properties: ids(p, ["Inference", "Status", "Kind", "Confidence", "First seen", "Last seen", "Your correction"]) } },
  ];
}

// Suggestions: what's waiting for an answer, and everything suggested so far.
function suggestionViews(p) {
  return [
    { name: "Waiting", type: "table", filter: { property: "Status", select: { equals: SUGGESTION_STATUS.waiting } },
      configuration: { type: "table", properties: ids(p, ["Suggestion", "Status", "Reason", "Asked"]) } },
    { name: "Everything", type: "table",
      configuration: { type: "table", properties: ids(p, ["Suggestion", "Status", "Reason", "Asked"]) } },
  ];
}

const collectionGalleryConfig = (p) => ({ type: "gallery", cover: { type: "page_cover" }, cover_size: "large", cover_aspect: "cover", properties: ids(p, ["Area", "Summary", "Item count"]) });

async function existingViewNames(ds) {
  const n = notion();
  const names = new Set();
  let cursor;
  do {
    const res = await n.views.list({ data_source_id: ds, start_cursor: cursor, page_size: 100 });
    for (const ref of res.results) {
      const v = await n.views.retrieve({ view_id: ref.id }).catch(() => null);
      if (v?.name) names.add(v.name);
    }
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return names;
}

async function addViews(target, label, views, report) {
  let names;
  try { names = await existingViewNames(target.ds); } catch (e) { report.push([false, `${label} views`, e.message]); return; }
  for (const { needs, ...v } of views) {
    if (names.has(v.name)) continue;
    try {
      await notion().views.create({ data_source_id: target.ds, database_id: target.database, ...v });
      report.push([true, `${label}: ${v.name}`, null]);
    } catch (e) {
      report.push([false, `${label}: ${v.name}`, e.message]);
    }
  }
}

// Adds the views to both databases and an overview to the home page. Safe to run again:
// views are matched by name, and the overview by its heading. Returns what happened.
export async function ensureViews() {
  const report = [];
  const { items, collections, profile, suggestions } = await ensureDatabases();
  await addViews(items, ITEMS, itemViews(items.properties), report);
  await addViews(profile, PROFILE, profileViews(profile.properties), report);
  if (suggestions) await addViews(suggestions, SUGGESTIONS, suggestionViews(suggestions.properties), report);
  await addViews(collections, COLLECTIONS, [
    { name: "Gallery", type: "gallery", sorts: collections.properties["Last added"] ? [{ property: "Last added", direction: "descending" }] : undefined, configuration: collectionGalleryConfig(collections.properties) },
  ], report);
  await ensureToFile(items, report);
  await ensureOverview(items, collections, report);
  await refreshCards(items, report);
  await refreshFilters(items, report);
  return report;
}

// Views made before a property existed don't show it: adds it to their cards. Notion
// gives property ids URL-encoded in some places and not in others.
async function refreshCards(items, report) {
  const n = notion();
  const p = items.properties;
  if (!p.Source) return;
  try {
    let cursor;
    do {
      const res = await n.views.list({ data_source_id: items.ds, start_cursor: cursor, page_size: 100 });
      for (const ref of res.results) {
        const v = await n.views.retrieve({ view_id: ref.id }).catch(() => null);
        const shown = v?.configuration?.properties;
        if (!v || !CARDS[v.name] || !Array.isArray(shown) || shown.some((x) => decodeURIComponent(x.property_id) === decodeURIComponent(p.Source.id))) continue;
        await n.request({ path: `views/${v.id}`, method: "patch", body: { configuration: { ...v.configuration, properties: ids(p, CARDS[v.name]) } } });
        report.push([true, `${v.name}: shows Source`, null]);
      }
      cursor = res.has_more ? res.next_cursor : undefined;
    } while (cursor);
  } catch (e) {
    report.push([false, "Showing Source on cards", e.message]);
  }
}

// Brings older "To do" and "On offer" views up to date, so archived items drop out.
async function refreshFilters(items, report) {
  const n = notion();
  try {
    let cursor;
    do {
      const res = await n.views.list({ data_source_id: items.ds, start_cursor: cursor, page_size: 100 });
      for (const ref of res.results) {
        const v = await n.views.retrieve({ view_id: ref.id }).catch(() => null);
        if (!v || !OPEN_FILTERS[v.name] || JSON.stringify(v.filter ?? {}).includes(STATUS.archived)) continue;
        await n.request({ path: `views/${v.id}`, method: "patch", body: { filter: OPEN_FILTERS[v.name] } });
        report.push([true, `${v.name}: leaves out archived items`, null]);
      }
      cursor = res.has_more ? res.next_cursor : undefined;
    } while (cursor);
  } catch (e) {
    report.push([false, "Leaving archived items out of views", e.message]);
  }
}

// A section at the top of the home page with what's saved but not yet filed, so it's
// clear what the next batch will pick up.
async function ensureToFile(items, report) {
  const n = notion();
  const label = `Home: ${TO_FILE_HEADING}`;
  try {
    const page = (await n.blocks.children.list({ block_id: config.notionPageId, page_size: 100 })).results;
    if (page.some((b) => b.type === "heading_2" && b.heading_2.rich_text.map((t) => t.plain_text ?? t.text?.content).join("") === TO_FILE_HEADING)) return;
    await n.blocks.children.append({
      block_id: config.notionPageId,
      position: { type: "start" },
      children: [
        { type: "heading_2", heading_2: { rich_text: text(TO_FILE_HEADING) } },
        { type: "paragraph", paragraph: { rich_text: text("Saved, and waiting for the evening batch to file them.") } },
      ],
    });
    // Notion's reply to a positioned append isn't just the new blocks, so find the
    // paragraph again and put the view straight after it.
    const now = (await n.blocks.children.list({ block_id: config.notionPageId, page_size: 5 })).results;
    const after = now[now.findIndex((b) => b.type === "heading_2") + 1];
    const p = items.properties;
    await n.views.create({
      data_source_id: items.ds,
      name: TO_FILE_HEADING,
      type: "gallery",
      filter: { property: "Status", select: { equals: STATUS.toFile } },
      sorts: [{ property: "Sent", direction: "descending" }],
      configuration: { type: "gallery", cover: { type: "page_cover" }, cover_size: "small", cover_aspect: "cover", properties: ids(p, ["Source", "Comment", "Sent"]) },
      create_database: { parent: { type: "page_id", page_id: config.notionPageId }, position: { type: "after_block", block_id: after.id } },
    });
    report.push([true, label, null]);
  } catch (e) {
    report.push([false, label, e.message]);
  }
}

async function ensureOverview(items, collections, report) {
  const n = notion();
  let page;
  try { page = (await n.blocks.children.list({ block_id: config.notionPageId, page_size: 100 })).results; } catch (e) { report.push([false, "Overview", e.message]); return; }
  const has = page.some((b) => b.type === "heading_2" && b.heading_2.rich_text.map((t) => t.plain_text ?? t.text?.content).join("") === OVERVIEW_HEADING);
  if (has) return;
  // The overview goes straight after the Items database, with its views in order under it.
  const afterItems = page.some((b) => b.id.replace(/-/g, "") === items.database.replace(/-/g, "")) ? { position: { type: "after_block", after_block: { id: items.database } } } : {};
  let heading;
  try {
    await n.blocks.children.append({ block_id: config.notionPageId, ...afterItems, children: [{ type: "heading_2", heading_2: { rich_text: text(OVERVIEW_HEADING) } }] });
    const now = (await n.blocks.children.list({ block_id: config.notionPageId, page_size: 100 })).results;
    heading = now.find((b) => b.type === "heading_2" && b.heading_2.rich_text.map((t) => t.plain_text ?? t.text?.content).join("") === OVERVIEW_HEADING);
  } catch (e) { report.push([false, "Overview", e.message]); return; }
  const here = { create_database: { parent: { type: "page_id", page_id: config.notionPageId }, position: { type: "after_block", block_id: heading.id } } };
  const p = items.properties;
  const linked = [
    [collections, { name: "Collections", type: "gallery", filter: { property: "Status", select: { does_not_equal: COLLECTION_STATUS.retired } },
      sorts: collections.properties["Last added"] ? [{ property: "Last added", direction: "descending" }] : undefined, configuration: collectionGalleryConfig(collections.properties) }],
    [items, { name: "New this week", type: "gallery", filter: { property: "Sent", date: { on_or_after: "one_week_ago" } }, sorts: [{ property: "Sent", direction: "descending" }],
      configuration: { type: "gallery", cover: { type: "page_cover" }, cover_size: "medium", cover_aspect: "cover", properties: ids(p, CARDS["New this week"]) } }],
    [items, { name: "Coming up", type: "calendar", filter: { property: "Due", date: { is_not_empty: true } },
      configuration: { type: "calendar", date_property_id: p.Due?.id, view_range: "week", properties: ids(p, ["Category"]) } }],
  ];
  // Each goes straight under the heading, so they're made last first.
  for (const [target, v] of [...linked].reverse()) {
    try {
      await n.views.create({ data_source_id: target.ds, ...v, ...here });
      report.push([true, `Overview: ${v.name}`, null]);
    } catch (e) {
      report.push([false, `Overview: ${v.name}`, e.message]);
    }
  }
}

// A gallery of a collection's items, placed on the collection's own page.
export async function collectionGallery(collectionId) {
  const { items } = await ensureDatabases();
  const p = items.properties;
  await notion().views.create({
    data_source_id: items.ds,
    name: "Items",
    type: "gallery",
    filter: { property: "Collection", relation: { contains: collectionId } },
    sorts: [{ property: "Sent", direction: "descending" }],
    configuration: { type: "gallery", cover: { type: "page_cover" }, cover_size: "medium", cover_aspect: "cover", properties: ids(p, CARDS.Items) },
    create_database: { parent: { type: "page_id", page_id: collectionId } },
  });
}
