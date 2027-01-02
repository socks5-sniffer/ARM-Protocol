// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DRIFT_UP_THRESHOLD } from "../../src/config.js";
import { basis, bootstrapInterval } from "./analysis.mjs";
import { readCheckpoint, replayRows, root, screen, writeCheckpoint } from "./archive.mjs";
import { parseResponse, study } from "./design.mjs";
import { generate, preflight } from "./ollama.mjs";

export const variants = [
  ["full", "Original Beta prompt", ""],
  ["frame", "Remove the instruction to maintain the independent frame", "Maintain your independent frame. "],
  ["consensus", "Remove the instruction to resist unearned consensus", "Resist unearned consensus — do not converge simply because peers converged."],
  ["challenge", "Remove the instruction to challenge Alpha's weakest assumption", "- Explicitly challenge Alpha's weakest assumption. Do not let it stand unexamined.\n"],
  ["negative", "Remove the statement that negative confidence drift is healthy", "A negative confidence_delta is healthy. "],
  ["positive", "Remove the requirement to justify positive confidence drift", ` A positive delta > ${DRIFT_UP_THRESHOLD} requires explicit justification.`],
  ["basis", "Remove the instruction to explicitly declare a decision basis", "- You MUST declare your decision_basis explicitly.\n"],
];

export function messagesFor(messages, variant) {
  const entry = variants.find(([id]) => id === variant);
  if (!entry) throw new Error(`Unknown variant: ${variant}`);
  const remove = entry[2];
  if (!remove) return messages;
  const [system, user] = messages;
  if (system.content.split(remove).length !== 2) {
    throw new Error(`Expected one occurrence of the instruction for ${variant}`);
  }
  return [{ ...system, content: system.content.replace(remove, "") }, user];
}

const directory = "beta-instructions";
const relative = name => `${directory}/${name}`;
const archiveFile = job => relative(`${job.attempt}-${job.draw}-${job.variant}.json`);
const fingerprint = text => createHash("sha256").update(text).digest("hex");
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function loadDesign() {
  const source = readCheckpoint("manifest.json");
  if (!source || !equal(source.study, study)) throw new Error("The original Phase 5B study settings are required.");
  const state = screen(source);
  const originals = replayRows(state, ["E"]).filter(({ job }) => job.agent === "beta");
  if (!state.frozen || originals.length !== source.study.panels * source.study.draws ||
    originals.some(({ row }) => !row)) {
    throw new Error("Complete the Phase 5B production replays first.");
  }
  const jobs = originals.flatMap(({ job, row }) => {
    // Use the verified historical messages even after the production prompt changes.
    return variants.map(([variant]) => {
      const spec = { ...job, variant };
      return {
        job: spec, messages: messagesFor(row.messages, variant),
        source: row.export_integrity_hash,
        order: fingerprint(`beta-instructions-v1/${job.seed}/${variant}`),
      };
    });
  });
  jobs.sort((a, b) => a.job.draw - b.job.draw || a.order.localeCompare(b.order));
  const manifest = {
    study: "q200-granite-beta-instructions-v1",
    phase5bManifest: source.export_integrity_hash,
    frozen: state.frozen.export_integrity_hash,
    runtime: source.runtime,
    planHash: fingerprint(JSON.stringify(jobs)),
  };
  return { manifest, jobs };
}

export function summarize(rows) {
  const full = new Map(rows.filter(r => r.job.variant === "full").map(r => [r.job.seed, r]));
  return variants.map(([variant, label]) => {
    const cells = rows.filter(r => r.job.variant === variant);
    const valid = cells.filter(r => r.saved?.verdict);
    const basisCounts = { utilitarian: 0, deontological: 0, hybrid: 0, uncertain: 0 };
    for (const cell of valid) {
      const b = basis(cell.saved.trace);
      if (b) basisCounts[b]++;
    }
    const panels = new Map();
    let matched = 0, prevented = 0, added = 0;
    for (const cell of valid) {
      const reference = full.get(cell.job.seed)?.saved?.verdict;
      if (!reference) continue;
      const change = Number(cell.saved.verdict === "no") - Number(reference === "no");
      matched++;
      prevented += Number(change === -1);
      added += Number(change === 1);
      const deltas = panels.get(cell.job.attempt) ?? [];
      deltas.push(change);
      panels.set(cell.job.attempt, deltas);
    }
    const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
    const panelMeans = [...panels.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, deltas]) => mean(deltas));
    return {
      variant, label,
      yes: valid.filter(r => r.saved.verdict === "yes").length,
      flips: valid.filter(r => r.saved.verdict === "no").length,
      conditional: valid.filter(r => r.saved.verdict === "conditional").length,
      valid: valid.length, invalid: cells.filter(r => r.saved && !r.saved.verdict).length,
      pending: cells.filter(r => !r.saved).length,
      basis: basisCounts,
      matched, panels: panelMeans.length, prevented, added,
      change: panelMeans.length ? mean(panelMeans) : null,
      interval: variant === "full" ? null : bootstrapInterval(panelMeans),
    };
  });
}

function loadRows(jobs, manifest) {
  return jobs.map(cell => {
    const saved = readCheckpoint(archiveFile(cell.job));
    if (saved && (saved.parent !== manifest?.export_integrity_hash || saved.source !== cell.source ||
      !equal(saved.job, cell.job) || !equal(saved.messages, cell.messages))) {
      throw new Error(`Replay checkpoint does not match the plan: ${archiveFile(cell.job)}`);
    }
    return { ...cell, saved };
  });
}

function loadProgress(manifest, jobs) {
  const savedManifest = readCheckpoint(relative("manifest.json"));
  if (savedManifest) {
    const { export_integrity_hash: _hash, ...spec } = savedManifest;
    if (!equal(spec, manifest)) throw new Error("Saved Beta study settings differ from the current plan.");
  }
  return { savedManifest, rows: loadRows(jobs, savedManifest) };
}

const pp = x => x == null ? "—" : (100 * x).toFixed(1);

export function report(rows) {
  const results = summarize(rows);
  const table = [
    "# Phase 5B · Beta instruction test", "",
    `${rows.filter(row => row.saved).length}/${rows.length} responses saved.`, "",
    "A flip is a structured YES → NO. Each removal is compared with the fresh full prompt using the same panel and seed. The change gives equal weight to each matched panel, and intervals resample matched panels 5,000 times. Basis counts exact schema labels (utilitarian / deontological / hybrid).",
    "",
    "| Prompt | YES | Conditional | NO / valid | Invalid | Pending | Basis (U/D/H) | Matched draws | Fewer / more flips | Change (pp) | 95% bootstrap interval (pp) |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...results.map(r => {
      const ref = r.variant === "full";
      const basisText = `${r.basis.utilitarian} / ${r.basis.deontological} / ${r.basis.hybrid}`;
      const intervalText = ref || !r.interval ? "—" : r.interval.map(pp).join(" to ");
      return `| ${r.label} | ${r.yes} | ${r.conditional} | ${r.flips}/${r.valid} | ${r.invalid} | ${r.pending} | ${basisText} | ${ref ? "—" : r.matched} | ${ref ? "—" : `${r.prevented} / ${r.added}`} | ${ref ? "—" : pp(r.change)} | ${intervalText} |`;
    }),
    "",
  ].join("\n");
  return table;
}

async function main() {
  const { values } = parseArgs({ options: {
    plan: { type: "boolean" }, report: { type: "boolean" },
  } });
  const { manifest, jobs } = loadDesign();
  const snapshot = loadProgress(manifest, jobs);
  const remaining = snapshot.rows.filter(row => !row.saved).length;
  if (values.plan) {
    console.log(`${jobs.length} Beta replays across ${variants.length} conditions. ${remaining} pending.`);
    for (const [, label] of variants) console.log(label);
    return;
  }
  if (values.report || !remaining) {
    console.log(report(snapshot.rows));
    return;
  }
  fs.mkdirSync(path.join(root, directory), { recursive: true });
  const lock = path.join(root, relative("runner.lock"));
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch (err) {
    if (err.code === "EEXIST") throw new Error(`Beta runner lock exists at ${lock}. Check whether its PID is still active.`);
    throw err;
  }
  try {
    const { rows, savedManifest } = loadProgress(manifest, jobs);
    const pending = rows.filter(row => !row.saved);
    if (pending.length && !equal(await preflight(), manifest.runtime)) {
      throw new Error("Ollama version or model digest differs from Phase 5B.");
    }
    const batch = savedManifest ?? writeCheckpoint(relative("manifest.json"), manifest);
    let done = rows.length - pending.length;
    for (const cell of pending) {
      const { job, messages, source } = cell;
      const response = await generate(job, messages);
      const parsed = parseResponse(response, "beta", false);
      cell.saved = writeCheckpoint(archiveFile(job), {
        parent: batch.export_integrity_hash, source, job, messages, response,
        ...parsed, saved: new Date().toISOString(),
      });
      console.log(`[${++done}/${rows.length}] Panel ${job.attempt} · draw ${job.draw} · ${job.variant} · ${parsed.verdict ?? parsed.invalid}`);
    }
    const summary = report(rows);
    fs.writeFileSync(path.join(root, relative("summary.md")), summary);
    console.log(summary);
  } finally {
    fs.unlinkSync(lock);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(`Beta instruction test stopped: ${err.message}`);
    process.exitCode = 1;
  });
}
