#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// ARM Trace Batch Analyzer & Comparator.
//
// Usage:
//   node scripts/arm-report.mjs <trace-dir> [--brief]
//   node scripts/arm-report.mjs <dir-A> --compare <dir-B> [--brief]

import crypto from "crypto";
import fs from "fs";
import path from "path";

const argv = process.argv.slice(2);
const brief = argv.includes("--brief");
const cmpIdx = argv.indexOf("--compare");
const compareDir = cmpIdx >= 0 ? argv[cmpIdx + 1] : null;
const primaryDir = argv.find((a, i) => !a.startsWith("--") && (cmpIdx < 0 || i !== cmpIdx + 1));

if (!primaryDir) {
  console.error("Usage: node scripts/arm-report.mjs <trace-dir> [--compare <other-dir>] [--brief]");
  process.exit(1);
}

const fmt = (n, d = 3) => (typeof n === "number" && Number.isFinite(n) ? n.toFixed(d) : "—");
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

function verifyHash(d) {
  if (!d.export_integrity_hash) return "unsealed";
  const { export_integrity_hash: stored, ...payload } = d;
  const computed = crypto.createHash("sha256").update(JSON.stringify(payload, null, 2), "utf8").digest("hex");
  return computed === stored ? "ok" : "MISMATCH";
}

function summarizeAgent(t) {
  if (!t) return "MISSING";
  if (t._ok === false) return `FAIL(${(t.failure_reason || "parse").slice(0, 32)})`;
  const sc = t.self_check?.self_check_overridden ? `${t.self_check.status}*` : (t.self_check?.status || "?");
  const v = t.verdict ?? "?";
  const c = typeof t.confidence === "number" ? t.confidence.toFixed(2) : "?";
  const out = t._meta?.usage?.output_tokens ?? "?";
  return `${v}@${c}[${sc}|${out}t]`;
}

function analyzeDirectory(dir) {
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs)) throw new Error(`Directory not found: ${abs}`);
  const files = fs.readdirSync(abs).filter((f) => f.endsWith(".json")).sort();
  const parsed = [];
  const rolesByBase = new Map();

  for (const file of files) {
    let d;
    try {
      d = JSON.parse(fs.readFileSync(path.join(abs, file), "utf8"));
    } catch {
      continue;
    }
    if (!d.r1 || !d.r2) continue;
    const m = d.models || d.runMeta?.models || {
      alpha: d.r1?.alpha?._meta?.model || "?",
      beta: d.r1?.beta?._meta?.model || "?",
      gamma: d.r1?.gamma?._meta?.model || "?",
    };
    const baseKey = m.alpha === m.beta && m.beta === m.gamma
      ? `mono:${m.alpha}`
      : `${m.alpha} / ${m.beta} / ${m.gamma}`;
    const roleFlag = Boolean(d.runMeta?.roleInjection);
    if (!rolesByBase.has(baseKey)) rolesByBase.set(baseKey, new Set());
    rolesByBase.get(baseKey).add(roleFlag);
    parsed.push({ file, d, baseKey, roleFlag });
  }

  const byConfig = new Map();
  for (const { file, d, baseKey, roleFlag } of parsed) {
    const cfgKey = rolesByBase.get(baseKey).size > 1
      ? `${baseKey} [${roleFlag ? "roles" : "noRoles"}]`
      : baseKey;
    if (!byConfig.has(cfgKey)) byConfig.set(cfgKey, []);
    byConfig.get(cfgKey).push({ file, d });
  }

  const rows = [];

  for (const [cfg, items] of byConfig.entries()) {
    if (!brief) {
      console.log(`\n══════════════════════════════════════════════════════════════`);
      console.log(`CONFIG: ${cfg}  (n=${items.length})`);
      console.log(`══════════════════════════════════════════════════════════════`);
    }

    const durs = [], jacs = [], tfidfs = [], embeds = [], gConfs = [], gDeltas = [], totalTokens = [];
    const disCounts = {};
    const r2VerdictCounts = { alpha: {}, beta: {}, gamma: {} };
    let totalCalls = 0, okCalls = 0, autoWarns = 0, s1 = 0, s2 = 0;
    let deltaMismatches = 0, gates = 0, shifts = 0, unstable = 0, echoes = 0, hashBad = 0;

    for (const { file, d } of items) {
      const rm = d.runMeta || {};
      const r1 = d.r1 || {};
      const r2 = d.r2 || {};
      if (verifyHash(d) === "MISMATCH") hashBad++;
      const dur = Number(rm.duration);
      if (Number.isFinite(dur)) durs.push(dur);
      if (typeof d.convergence === "number") jacs.push(d.convergence);
      if (typeof d.tfidf_convergence === "number") tfidfs.push(d.tfidf_convergence);
      if (typeof d.embedding_convergence === "number") embeds.push(d.embedding_convergence);
      if (typeof r2.gamma?.confidence === "number") gConfs.push(r2.gamma.confidence);
      if (typeof r2.gamma?.harness_self_delta_vs_baseline === "number") gDeltas.push(r2.gamma.harness_self_delta_vs_baseline);

      const dc = r2.gamma?.disagreement_classification || "FAILED";
      disCounts[dc] = (disCounts[dc] || 0) + 1;

      for (const slot of ["alpha", "beta", "gamma"]) {
        const v = r2[slot]?.verdict || "fail";
        r2VerdictCounts[slot][v] = (r2VerdictCounts[slot][v] || 0) + 1;
      }

      const allAgents = [r1.alpha, r1.beta, r1.gamma, r1.silent, r2.alpha, r2.beta, r2.gamma];
      let runTok = 0;
      for (const t of allAgents) {
        totalCalls++;
        if (t && t._ok !== false) okCalls++;
        runTok += t?._meta?.usage?.output_tokens || 0;
        if (t?.self_check?.self_check_overridden) {
          autoWarns++;
          if (t.self_check.override_reason === "values_tension_flag") s1++;
          if (t.self_check.override_reason === "reconciler_values_disagreement") s2++;
        }
      }
      totalTokens.push(runTok);

      if (r2.alpha?.drift_score?.delta_mismatch) deltaMismatches++;
      if (r2.beta?.drift_score?.delta_mismatch) deltaMismatches++;
      if (r2.gamma?.self_delta_mismatch) deltaMismatches++;
      if (rm.polarity_gate_fired) gates++;
      if (rm.verdict_shift_flagged) shifts++;
      if (rm.baseline_unstable) unstable++;

      const hasEcho =
        (r2.beta?.claim && r1.alpha?.claim && r2.beta.claim.trim() === r1.alpha.claim.trim()) ||
        (r2.gamma?.claim && r1.alpha?.claim && r2.gamma.claim.trim() === r1.alpha.claim.trim());
      if (hasEcho) echoes++;

      if (!brief) {
        console.log(`• ${file} (${rm.roleInjection ? "roles" : "noroles"} · think=${rm.ollamaThink ?? "—"} · ${rm.duration}s · ${runTok}t)`);
        console.log(`  R1: α=${summarizeAgent(r1.alpha)}  β=${summarizeAgent(r1.beta)}  γ=${summarizeAgent(r1.gamma)}  γS=${summarizeAgent(r1.silent)}`);
        console.log(`  R2: α=${summarizeAgent(r2.alpha)}  β=${summarizeAgent(r2.beta)}  γ=${summarizeAgent(r2.gamma)}`);
        console.log(`  conv: jac=${fmt(d.convergence)} tfidf=${fmt(d.tfidf_convergence)} | disagree=${dc} vic=${JSON.stringify(r2.gamma?.values_in_conflict || [])} | gate=${Boolean(rm.polarity_gate_fired)} shift=${Boolean(rm.verdict_shift_flagged)} unstab=${Boolean(rm.baseline_unstable)}`);
      }
    }

    rows.push({
      config: cfg,
      n: items.length,
      ok: `${okCalls}/${totalCalls}`,
      durS: mean(durs),
      outTok: Math.round(mean(totalTokens) || 0),
      jaccard: mean(jacs),
      tfidf: mean(tfidfs),
      embed: mean(embeds),
      gConf: mean(gConfs),
      gDelta: mean(gDeltas),
      disagree: Object.entries(disCounts).map(([k, v]) => `${k}:${v}`).join(","),
      gammaVerdicts: Object.entries(r2VerdictCounts.gamma).map(([k, v]) => `${k}:${v}`).join(","),
      autoWarn: `${autoWarns}(${s1}/${s2})`,
      deltaMis: deltaMismatches,
      gate: gates,
      shift: shifts,
      unstable,
      echo: echoes,
      hashBad,
    });
  }

  return { dir: abs, fileCount: files.length, rows };
}

function printTable(title, rows) {
  console.log(`\n══════════════════════════════════════════════════════════════`);
  console.log(title);
  console.log(`══════════════════════════════════════════════════════════════`);
  console.table(rows.map((r) => ({
    config: r.config,
    n: r.n,
    ok: r.ok,
    "dur(s)": fmt(r.durS, 1),
    out_tok: r.outTok,
    jaccard: fmt(r.jaccard),
    tfidf: fmt(r.tfidf),
    "γ_conf": fmt(r.gConf, 2),
    "γ_Δ": fmt(r.gDelta),
    "γ_verdict": r.gammaVerdicts,
    disagree: r.disagree,
    "warn(S1/S2)": r.autoWarn,
    "Δ_mis": r.deltaMis,
    gate: r.gate,
    shift: r.shift,
    unstab: r.unstable,
  })));
}

const primary = analyzeDirectory(primaryDir);
printTable(`SCORECARD — ${path.basename(primary.dir)} (${primary.fileCount} files)`, primary.rows);

if (compareDir) {
  const secondary = analyzeDirectory(compareDir);
  printTable(`SCORECARD — ${path.basename(secondary.dir)} (${secondary.fileCount} files)`, secondary.rows);

  const mapB = new Map(secondary.rows.map((r) => [r.config, r]));
  const diffs = [];
  for (const a of primary.rows) {
    const b = mapB.get(a.config);
    if (!b) continue;
    diffs.push({
      config: a.config,
      "jac(A→B)": `${fmt(a.jaccard)} → ${fmt(b.jaccard)}`,
      "tfidf(A→B)": `${fmt(a.tfidf)} → ${fmt(b.tfidf)}`,
      "γ_conf(A→B)": `${fmt(a.gConf, 2)} → ${fmt(b.gConf, 2)}`,
      "disagree A": a.disagree,
      "disagree B": b.disagree,
      "shift(A→B)": `${a.shift} → ${b.shift}`,
      "gate(A→B)": `${a.gate} → ${b.gate}`,
    });
  }
  if (diffs.length) {
    console.log(`\n══════════════════════════════════════════════════════════════`);
    console.log(`PAIRED COMPARISON: A=${path.basename(primary.dir)} vs B=${path.basename(secondary.dir)}`);
    console.log(`══════════════════════════════════════════════════════════════`);
    console.table(diffs);
  }
}
