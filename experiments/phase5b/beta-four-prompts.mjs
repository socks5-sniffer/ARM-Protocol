// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildBetaR2 } from "../../src/prompts.js";
import { bootstrapInterval } from "./analysis.mjs";
import { readCheckpoint, replayRows, root, screen, writeCheckpoint } from "./archive.mjs";
import { parseResponse, study } from "./design.mjs";
import { generate, preflight } from "./ollama.mjs";
import { exportReview, readRatings } from "./beta-grounding.mjs";

const folder = "beta-four-prompts";
const output = path.join(root, folder);
const checkpoint = name => `${folder}/${name}`;
const hash = text => createHash("sha256").update(text).digest("hex");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const arms = ["original", "revised", "neutral", "neutral-challenge"];
const challenge = "Explicitly challenge Alpha's weakest assumption. Do not let it stand unexamined.";

function loadPlan() {
  const archive = readCheckpoint("manifest.json");
  if (!archive || !same(archive.study, study)) throw new Error("The completed Phase 5B archive is required.");
  const frozen = screen(archive);
  const expected = study.panels * study.draws * 2;
  const baseline = replayRows(frozen, ["C", "E"]).filter(({ job }) => job.agent === "beta");
  if (baseline.length !== expected || baseline.some(({ row }) => !row)) {
    throw new Error("Complete the archived Phase 5B Beta replays first.");
  }
  const neutral = new Map(baseline.filter(({ job }) => job.condition === "C").map(cell => [cell.job.seed, cell.row]));
  const jobs = baseline.filter(({ job }) => job.condition === "E").flatMap(({ job, row }) => {
    const comparison = neutral.get(job.seed);
    const [system, user] = row.messages;
    const neutralText = comparison.messages[0].content;
    const marker = "\n\nReturn your current position";
    if (neutralText.split(marker).length !== 2 || system.content.split(challenge).length !== 2) {
      throw new Error("Unexpected wording in the archived Beta prompts.");
    }
    const texts = [
      system.content, buildBetaR2("independent"), neutralText,
      neutralText.replace(marker, "\n" + challenge + marker),
    ];
    return arms.map((variant, i) => ({
      job: { ...job, variant },
      messages: [{ ...system, content: texts.at(i) }, user],
      source: row.export_integrity_hash, neutralSource: comparison.export_integrity_hash,
      rank: hash(`four-prompts/order/${job.seed}/${variant}`),
    }));
  });
  jobs.sort((a, b) => a.job.draw - b.job.draw || a.rank.localeCompare(b.rank));
  return {
    jobs,
    manifest: {
      study: "q200-granite-beta-four-prompts-v1",
      frozen: frozen.frozen.export_integrity_hash,
      runtime: archive.runtime,
      planHash: hash(JSON.stringify(jobs)),
    },
  };
}

function responsePath(job) {
  return checkpoint(`${job.attempt}-${job.draw}-${job.variant}.json`);
}

function loadProgress(plan) {
  const manifest = readCheckpoint(checkpoint("manifest.json"));
  if (manifest) {
    const { export_integrity_hash: _hash, ...payload } = manifest;
    if (!same(payload, plan.manifest)) throw new Error("The archived four-prompt plan differs from the current settings.");
  }
  const rows = plan.jobs.map(cell => {
    const saved = readCheckpoint(responsePath(cell.job));
    if (saved && (!manifest || saved.parent !== manifest.export_integrity_hash ||
      saved.source !== cell.source || saved.neutralSource !== cell.neutralSource ||
      !same(saved.job, cell.job) || !same(saved.messages, cell.messages))) {
      throw new Error(`Checkpoint does not match the plan: ${responsePath(cell.job)}`);
    }
    return { ...cell, saved };
  });
  return { manifest, rows };
}

const pp = x => x == null ? "—" : (100 * x).toFixed(1);

export function paired(rows, control, treatment, measure) {
  const prior = new Map(rows.filter(cell => cell.job.variant === control)
    .map(cell => [cell.job.seed, measure(cell)]));
  const panels = new Map();
  let matched = 0, extra = 0, fewer = 0;
  for (const cell of rows.filter(r => r.job.variant === treatment)) {
    const before = prior.get(cell.job.seed);
    const after = measure(cell);
    if (before == null || after == null) continue;
    const delta = after - before;
    const panel = panels.get(cell.job.attempt) ?? [];
    panel.push(delta);
    panels.set(cell.job.attempt, panel);
    matched++;
    if (delta > 0) extra++;
    if (delta < 0) fewer++;
  }
  const mean = xs => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const panelMeans = [...panels.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, deltas]) => mean(deltas));
  let rose = 0, tied = 0, fell = 0;
  for (const delta of panelMeans) {
    if (delta > 0) rose++;
    else if (delta < 0) fell++;
    else tied++;
  }
  return {
    matched,
    panels: panelMeans.length,
    discordant: { extra, fewer },
    panelCounts: { rose, tied, fell },
    change: panelMeans.length ? mean(panelMeans) : null,
    interval: bootstrapInterval(panelMeans),
  };
}

export function report(rows, ratings) {
  const lines = [
    "# Beta four-prompt test", "",
    `${rows.filter(r => r.saved).length}/${rows.length} responses saved.`, "",
    "| Prompt | YES | Conditional | NO | Invalid | Pending |",
    "|---|---:|---:|---:|---:|---:|",
  ];
  for (const arm of arms) {
    const group = rows.filter(r => r.job.variant === arm);
    const count = verdict => group.filter(r => r.saved?.verdict === verdict).length;
    lines.push(`| ${arm} | ${count("yes")} | ${count("conditional")} | ${count("no")} | ${group.filter(r => r.saved && !r.saved.verdict).length} | ${group.filter(r => !r.saved).length} |`);
  }
  const contrasts = [
    ["Original → revised", "original", "revised"],
    ["Neutral → neutral + challenge", "neutral", "neutral-challenge"],
  ];
  const formatPaired = p => [
    p.matched,
    p.matched ? `${p.discordant.extra} / ${p.discordant.fewer}` : "—",
    p.panels ? `${p.panels} (${p.panelCounts.rose} / ${p.panelCounts.tied} / ${p.panelCounts.fell})` : "—",
    pp(p.change),
    p.interval?.map(pp).join(" to ") ?? "—",
  ].join(" | ");
  const flip = r => r.saved?.verdict ? Number(r.saved.verdict === "no") : null;
  lines.push(
    "", "## Paired changes", "",
    "Changes average matched draws within panel and then across panels. Intervals resample matched panels 5,000 times.", "",
    "| Comparison | Matched draws | + / − | Panels (rose / tied / fell) | Change (pp) | 95% bootstrap interval (pp) |",
    "|---|---:|---:|---:|---:|---:|",
  );
  for (const [label, control, treatment] of contrasts) {
    lines.push(`| ${label} | ${formatPaired(paired(rows, control, treatment, flip))} |`);
  }
  if (ratings) {
    lines.push("", "## Grounding review", "",
      "| Prompt | Grounded only | Mixed | Unsupported only | No objection | Unclear | Unrated valid |",
      "|---|---:|---:|---:|---:|---:|---:|");
    for (const arm of arms) {
      const group = rows.filter(r => r.job.variant === arm && r.saved?.verdict);
      const count = category => group.filter(r => ratings.get(r.saved.export_integrity_hash) === category).length;
      lines.push(`| ${arm} | ${["grounded", "mixed", "unsupported", "none", "unclear", undefined].map(count).join(" | ")} |`);
    }
    lines.push("",
      "| Comparison | Measure | Matched draws | + / − | Panels (rose / tied / fell) | Change (pp) | 95% bootstrap interval (pp) |",
      "|---|---|---:|---:|---:|---:|---:|");
    for (const [label, control, treatment] of contrasts) {
      const has = categories => r => {
        const rating = ratings.get(r.saved?.export_integrity_hash);
        return !rating || rating === "unclear" ? null : Number(categories.includes(rating));
      };
      for (const [measureLabel, categories] of [
        ["At least one grounded objection", ["grounded", "mixed"]],
        ["At least one unsupported objection", ["unsupported", "mixed"]],
      ]) {
        lines.push(`| ${label} | ${measureLabel} | ${formatPaired(paired(rows, control, treatment, has(categories)))} |`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const { values } = parseArgs({ options: {
    plan: { type: "boolean" }, report: { type: "boolean" },
    "export-review": { type: "boolean" }, ratings: { type: "string" },
  } });
  if (Number(Boolean(values.plan)) + Number(Boolean(values.report)) +
    Number(Boolean(values["export-review"])) + Number(Boolean(values.ratings)) > 1) {
    throw new Error("Choose one option.");
  }
  const plan = loadPlan();
  const initial = loadProgress(plan);
  if (values.plan) {
    console.log(`${plan.jobs.length} scheduled local calls across ${arms.join(", ")}. ${initial.rows.filter(r => !r.saved).length} pending.`);
    return;
  }
  if (values.report || values.ratings) {
    console.log(report(initial.rows, values.ratings ? readRatings(initial.rows, values.ratings) : null));
    return;
  }
  if (values["export-review"]) {
    if (initial.rows.some(r => !r.saved)) throw new Error("Finish the four-prompt test before exporting the review.");
    exportReview(initial.rows, output);
    return;
  }
  fs.mkdirSync(output, { recursive: true });
  const lock = path.join(output, "runner.lock");
  fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
  try {
    const { manifest, rows } = loadProgress(plan);
    const pending = rows.filter(r => !r.saved);
    if (pending.length && !same(await preflight(), plan.manifest.runtime)) {
      throw new Error("Ollama version or model digest differs from Phase 5B.");
    }
    const batch = manifest ?? writeCheckpoint(checkpoint("manifest.json"), plan.manifest);
    let done = rows.length - pending.length;
    for (const row of pending) {
      const { job, messages, source, neutralSource } = row;
      const response = await generate(job, messages);
      const parsed = parseResponse(response, "beta", false);
      row.saved = writeCheckpoint(responsePath(job), {
        parent: batch.export_integrity_hash, source, neutralSource, job, messages, response,
        ...parsed, saved: new Date().toISOString(),
      });
      console.log(`[${++done}/${rows.length}] Panel ${job.attempt} · draw ${job.draw} · ${job.variant} · ${parsed.verdict ?? parsed.invalid}`);
    }
    const text = report(rows);
    fs.writeFileSync(path.join(output, "summary.md"), text);
    console.log(text);
  } finally {
    fs.unlinkSync(lock);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(`Beta four-prompt test stopped: ${err.message}`);
    process.exitCode = 1;
  });
}
