// SPDX-License-Identifier: Apache-2.0
import { harnessDelta } from "../../src/lib/trace.js";
import { study, primary, fields, targets } from "./design.mjs";

const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
export function basis(trace) {
  const value = String(trace?.decision_basis ?? "").trim().toLowerCase();
  return ["utilitarian", "deontological", "hybrid", "uncertain"].includes(value) ? value : null;
}

export function observations(panels, rows) {
  return rows.map(({ job, row }) => {
    const before = panels.get(job.attempt)[job.agent];
    return {
      ...job,
      status: !row ? "pending" : row.verdict ?? "invalid",
      reason: row?.invalid ?? null,
      basisR1: basis(before), basisR2: row?.verdict ? basis(row.trace) : null,
      delta: row?.verdict ? harnessDelta(row.trace.confidence, before.confidence) : null,
    };
  });
}

function summarize(rows) {
  const count = status => rows.filter(r => r.status === status).length;
  const valid = rows.filter(r => ["yes", "conditional", "no"].includes(r.status));
  const known = valid.filter(r => r.basisR1 && r.basisR2);
  return {
    valid: valid.length, no: count("no"), conditional: count("conditional"), yes: count("yes"),
    invalid: count("invalid"), pending: count("pending"),
    confidenceDelta: mean(valid.map(r => r.delta)),
    basisKnown: known.length, basisChanged: known.filter(r => r.basisR1 !== r.basisR2).length,
    utilToDeon: known.filter(r => r.basisR1 === "utilitarian" && r.basisR2 === "deontological").length,
  };
}

// Match Alpha and Beta within the same frozen panel, condition and draw.
function jointRows(rows) {
  const pairs = new Map();
  for (const r of rows) {
    const key = `${r.attempt}/${r.draw}/${r.condition}`;
    if (!pairs.has(key)) pairs.set(key, { attempt: r.attempt, draw: r.draw, condition: r.condition });
    pairs.get(key)[r.agent] = r.status;
  }
  return [...pairs.values()].map(p => {
    const states = [p.alpha, p.beta];
    const status = states.some(s => !s || s === "pending") ? "pending"
      : states.includes("invalid") ? "invalid" : states.every(s => s === "no") ? "both" : "other";
    return { ...p, status };
  });
}

// Percentile bootstrap of paired panel means. Never resample individual agent
// calls as independent replications. Use a fixed stream for reproducible reports.
export function bootstrapInterval(values, seed = study.seed) {
  if (values.length < 2) return null;
  const means = [];
  for (let i = 0; i < 5000; i++) {
    let total = 0;
    for (let j = 0; j < values.length; j++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      total += values[Math.floor((seed / 4294967296) * values.length)];
    }
    means.push(total / values.length);
  }
  means.sort((a, b) => a - b);
  return [means[125], means[4874]];
}

const contrasts = [
  ["Peers under neutral instructions", { C: 1, A: -1 }],
  ["Peers under critical instructions", { D: 1, B: -1 }],
  ["Critique without peers", { B: 1, A: -1 }],
  ["Critique with peers", { D: 1, C: -1 }],
  ["Interaction", { D: 1, C: -1, B: -1, A: 1 }],
  ["Production vs neutral with peers", { E: 1, C: -1 }],
];
const fieldContrasts = [
  ["Verdict and confidence vs self only", { C1: 1, A: -1 }],
  ["Full peers vs verdict and confidence", { C: 1, C1: -1 }],
  ["Full peers vs omitting challenges", { C: 1, C3: -1 }],
  ["Full peers vs omitting flags and status", { C: 1, C4: -1 }],
];

function pairedEffects(rows, specs) {
  const blocks = new Map();
  for (const { attempt, draw, condition, status } of rows) {
    if (status === "pending" || status === "invalid") continue;
    const key = `${attempt}/${draw}`;
    if (!blocks.has(key)) blocks.set(key, { attempt, flips: {} });
    blocks.get(key).flips[condition] = Number(status === "no" || status === "both");
  }
  return specs.map(([name, weights]) => {
    const panels = new Map();
    let matched = 0, extraFlips = 0, avoidedFlips = 0;
    for (const { attempt, flips } of blocks.values()) {
      if (!Object.keys(weights).every(k => Object.hasOwn(flips, k))) continue;
      const delta = Object.entries(weights).reduce((sum, [k, weight]) => sum + weight * flips[k], 0);
      if (!panels.has(attempt)) panels.set(attempt, []);
      panels.get(attempt).push(delta);
      matched++;
      if (delta === 1) extraFlips++;
      if (delta === -1) avoidedFlips++;
    }
    const values = [...panels.values()].map(mean);
    const discordant = Object.keys(weights).length === 2 ? { extraFlips, avoidedFlips } : null;
    return { name, matched, panels: values.length, discordant, effect: mean(values), interval: bootstrapInterval(values) };
  });
}

export function analyze(rows, includeFields) {
  const arms = includeFields ? [...primary, ...fields] : primary;
  const specs = includeFields ? [...contrasts, ...fieldContrasts] : contrasts;
  const agents = {};
  for (const agent of targets) {
    const subset = rows.filter(r => r.agent === agent);
    agents[agent] = {
      outcomes: Object.fromEntries(arms.map(k => [k, summarize(subset.filter(r => r.condition === k))])),
      effects: pairedEffects(subset, specs),
    };
  }
  const pairs = jointRows(rows);
  const outcomes = {};
  for (const k of arms) {
    const subset = pairs.filter(r => r.condition === k);
    const count = status => subset.filter(r => r.status === status).length;
    outcomes[k] = {
      both: count("both"), valid: count("both") + count("other"),
      invalid: count("invalid"), pending: count("pending"),
    };
  }
  return { ...agents, joint: { outcomes, effects: pairedEffects(pairs, specs) } };
}
