// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const categories = ["grounded", "mixed", "unsupported", "none", "unclear"];

function reviewItems(rows) {
  return rows.filter(r => r.saved?.verdict).map(r => {
    const hash = r.saved.export_integrity_hash;
    const id = createHash("sha256").update("beta-grounding/" + hash).digest("hex").slice(0, 16);
    return { id, hash, r };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

export function exportReview(rows, output) {
  const file = path.join(output, "grounding-review.json");
  const items = reviewItems(rows).map(({ id, r }) => ({
    id,
    rating: "",
    evidence: "",
    scenarioAndPeerTraces: r.messages[1].content,
    betaReply: r.saved.response.raw,
  }));
  fs.writeFileSync(file, JSON.stringify(items, null, 2), { encoding: "utf8", flag: "wx" });
  console.log(`Review ${items.length} valid responses in ${file}. Save the scored copy under a new name.`);
}

export function readRatings(rows, file) {
  const expected = new Map(reviewItems(rows).map(item => [item.id, item.hash]));
  const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!Array.isArray(parsed)) throw new Error("Ratings must be an array from the review export.");
  const seen = new Set();
  const ratings = new Map();
  for (const row of parsed) {
    if (!row || !expected.has(row.id) || seen.has(row.id)) {
      throw new Error(`Unknown or duplicate review ID: ${row?.id}`);
    }
    seen.add(row.id);
    if (row.rating === "") continue;
    if (!categories.includes(row.rating) || typeof row.evidence !== "string" || !row.evidence.trim()) {
      throw new Error(`Select an allowed rating and add an evidence note for ${row.id}.`);
    }
    ratings.set(expected.get(row.id), row.rating);
  }
  return ratings;
}
