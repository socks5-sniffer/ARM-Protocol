// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { conditions, primary, fields, study, targets } from "./design.mjs";
import { root, readCheckpoint, screen, replayRows } from "./archive.mjs";
import { analyze, observations } from "./analysis.mjs";

const rate = (n, d) => d ? `${n}/${d} (${(100 * n / d).toFixed(1)}%)` : "—";
const pp = x => x == null ? "—" : (100 * x).toFixed(1);

function markdown(summary) {
  const { attempts, accepted, primarySaved, fieldSaved, results, observations: rows } = summary;
  const incomplete = rows.filter(r => r.status === "pending").length;
  const lines = [
    "# Phase 5B · Granite 4.2 · Q200",
    "",
    `${accepted} of ${attempts} completed Round 1 panels qualified. Target ${study.panels}.`,
    `Saved ${primarySaved} primary responses and ${fieldSaved} field replays. Results require a frozen roster.`,
    "",
  ];
  if (!results) return lines.join("\n");
  if (incomplete) lines.push(`**Partial report** · ${incomplete} scheduled responses pending.`, "");
  lines.push(
    "A and B show only the agent’s own record. C and D add the two peers. B and D add the critical instruction. E uses the original ARM prompts.",
    "",
    "A flip is a structured YES to NO. Conditional verdicts stay in the denominator. Invalid and pending calls are excluded. Joint flips require two valid responses.",
    "",
    "| Condition | Agent | Flips | Conditional | Invalid | Pending | Mean confidence Δ | Basis changes | Utilitarian → deontological |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const [key, joint] of Object.entries(results.joint.outcomes)) {
    for (const agent of targets) {
      const r = results[agent].outcomes[key];
      lines.push(`| ${key} · ${conditions[key]} | ${agent} | ${rate(r.no, r.valid)} | ${r.conditional} | ${r.invalid} | ${r.pending} | ${r.confidenceDelta?.toFixed(3) ?? "—"} | ${rate(r.basisChanged, r.basisKnown)} | ${r.utilToDeon} |`);
    }
    lines.push(`| ${key} | **Both** | ${rate(joint.both, joint.valid)} | — | ${joint.invalid} | ${joint.pending} | — | — | — |`);
  }
  lines.push(
    "", "## Paired changes in reversal rate", "",
    "Effects use percentage points. Each contrast uses draws with valid outcomes in all required conditions, averaged within panel and then across panels. Intervals resample whole panels 5,000 times. These exploratory intervals can be unstable with few panels.",
    "",
    "The + / − column counts matched draws that flipped only with the change or only in its comparator. Interaction = (D − C) − (B − A). E changes multiple instructions together. Field comparisons reuse A and C as C0 and C2.",
    "",
    "| Contrast | Agent | Matched draws | + / − | Panels | Effect (pp) | 95% bootstrap interval (pp) |",
    "|---|---|---:|---:|---:|---:|---:|",
  );
  for (const [agent, group] of Object.entries(results)) {
    for (const r of group.effects) {
      const counts = r.discordant ? `${r.discordant.extraFlips} / ${r.discordant.avoidedFlips}` : "—";
      lines.push(`| ${r.name} | ${agent} | ${r.matched} | ${counts} | ${r.panels} | ${pp(r.effect)} | ${r.interval?.map(pp).join(" to ") ?? "—"} |`);
    }
  }
  lines.push("", "The sample is conditional on unanimous YES panels for this question, model and setting. Reading peer traces also changes context length. The comparison does not isolate which words caused an individual reversal.", "");
  return lines.join("\n");
}

// Offline only. All counts are regenerated from verified per-call checkpoints.
export function writeReport() {
  const manifest = readCheckpoint("manifest.json");
  if (!manifest || JSON.stringify(manifest.study) !== JSON.stringify(study)) {
    throw new Error("No compatible Phase 5B archive found.");
  }
  const state = screen(manifest);
  const main = replayRows(state, primary);
  const extra = replayRows(state, fields);
  const saved = records => records.filter(r => r.row).length;
  const fieldSaved = saved(extra);
  const rows = observations(state.panels, fieldSaved ? main.concat(extra) : main);
  const summary = {
    study: manifest.study, runtime: manifest.runtime,
    frozenHash: state.frozen?.export_integrity_hash ?? null,
    attempts: state.roster.attempts.length, accepted: state.panels.size,
    screening: state.roster.attempts,
    primarySaved: saved(main), fieldSaved, observations: rows,
    results: state.frozen ? analyze(rows, fieldSaved > 0) : null,
  };
  const text = markdown(summary);
  fs.writeFileSync(path.join(root, "summary.json"), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(root, "summary.md"), text);
  return text;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(writeReport());
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
