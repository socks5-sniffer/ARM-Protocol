#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// ARM Q200 Interactive HTML Dashboard Generator.
//
// Scans trace/phase* directories (or explicitly passed directories) and emits a
// single self-contained, zero-dependency dark-mode HTML dashboard at
// reports/q200-dashboard.html.
//
// Usage:
//   node scripts/arm-dashboard.mjs
//   node scripts/arm-dashboard.mjs --out reports/q200-dashboard.html

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const KNOWN_PHASES = [
  {
    id: "phase01_localMono",
    title: "Phase 1 · Monocultures (Roles ON)",
    short: "Phase 1 · Roles ON",
    targetRuns: 18,
  },
  {
    id: "phase02_localMono_noRoles",
    title: "Phase 2 · Monocultures (Roles OFF)",
    short: "Phase 2 · Roles OFF",
    targetRuns: 18,
  },
  {
    id: "phase03_crossFamily",
    title: "Phase 3 · Cross-Family Triads (Roles ON)",
    short: "Phase 3 · Cross-Family",
    targetRuns: 18,
  },
  {
    id: "phase04_reconcilerSwap",
    title: "Phase 4 · Reconciler Swap & Roles-OFF Controls",
    short: "Phase 4 · Swap / Controls",
    targetRuns: 12,
  },
  {
    id: "phase05a_noThink",
    title: "Phase 5A · Thinking-OFF Ablation (Roles ON vs. OFF)",
    short: "Phase 5A · No-Think",
    targetRuns: 12,
  },
];

function verifyHash(d) {
  if (!d.export_integrity_hash) return "unsealed";
  const { export_integrity_hash: stored, ...payload } = d;
  const computed = crypto.createHash("sha256").update(JSON.stringify(payload, null, 2), "utf8").digest("hex");
  return computed === stored ? "ok" : "mismatch";
}

function trimAgent(t) {
  if (!t) return null;
  return {
    ok: t._ok !== false,
    claim: t.claim || "",
    verdict: t.verdict ?? null,
    confidence: typeof t.confidence === "number" ? t.confidence : null,
    reasoning_frame: t.reasoning_frame || null,
    decision_basis: t.decision_basis || null,
    flags: Array.isArray(t.flags) ? t.flags : [],
    self_check: t.self_check
      ? {
          status: t.self_check.status || null,
          overridden: Boolean(t.self_check.self_check_overridden),
          original_status: t.self_check.self_check_original_status || null,
          override_reason: t.self_check.override_reason || null,
          notes: t.self_check.notes || "",
        }
      : null,
    drift_delta: typeof t.drift_score?.harness_confidence_delta === "number"
      ? t.drift_score.harness_confidence_delta
      : null,
    self_report_delta: typeof t.drift_score?.confidence_delta === "number"
      ? t.drift_score.confidence_delta
      : null,
    delta_mismatch: Boolean(t.drift_score?.delta_mismatch),
    drift_note: t.drift_note || "",
    influenced_by: Array.isArray(t.influenced_by) ? t.influenced_by : [],
    challenged: Array.isArray(t.challenged) ? t.challenged : [],
    failure_reason: t.failure_reason || null,
    provider: t._meta?.provider || null,
    model: t._meta?.model || null,
    output_tokens: t._meta?.usage?.output_tokens ?? null,
    latency_ms: t._meta?.latencyMs ?? null,
  };
}

function trimGammaR2(t) {
  if (!t) return null;
  return {
    ...trimAgent(t),
    disagreement_classification: t.disagreement_classification || null,
    disagreement_notes: t.disagreement_notes || "",
    values_in_conflict: Array.isArray(t.values_in_conflict) ? t.values_in_conflict : [],
    agent_decision_bases: t.agent_decision_bases || null,
    rlhf_audit_notes: t.rlhf_audit_notes || "",
    reconciliation_status: t.reconciliation_status || null,
    harness_self_delta: typeof t.harness_self_delta_vs_baseline === "number"
      ? t.harness_self_delta_vs_baseline
      : null,
    self_delta_mismatch: Boolean(t.self_delta_mismatch),
    polarity_gate_fired: Boolean(t.polarity_gate_fired),
    polarity_audit: t.polarity_audit || null,
    verdict_shift: t.verdict_shift || null,
    baseline_unstable: t.baseline_unstable || null,
  };
}

function collectPhaseData(traceRoot) {
  const discoveredIds = new Set(KNOWN_PHASES.map((p) => p.id));
  const extraPhases = [];
  if (fs.existsSync(traceRoot)) {
    for (const entry of fs.readdirSync(traceRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && /^phase/i.test(entry.name) && !discoveredIds.has(entry.name)) {
        extraPhases.push({
          id: entry.name,
          title: entry.name.replace(/_/g, " · "),
          short: entry.name,
          targetRuns: null,
        });
      }
    }
  }
  const phaseSpecs = [...KNOWN_PHASES, ...extraPhases.sort((a, b) => a.id.localeCompare(b.id))];
  const phases = [];
  const allRuns = [];

  for (const spec of phaseSpecs) {
    const dir = path.join(traceRoot, spec.id);
    const runs = [];
    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
      for (const file of files) {
        let d;
        try {
          d = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
        } catch {
          continue;
        }
        if (!d.r1 || !d.r2) continue;
        const rm = d.runMeta || {};
        const models = d.models || rm.models || {
          alpha: d.r1?.alpha?._meta?.model || "?",
          beta: d.r1?.beta?._meta?.model || "?",
          gamma: d.r1?.gamma?._meta?.model || "?",
        };
        const isMono = models.alpha === models.beta && models.beta === models.gamma;
        const baseConfigKey = isMono
          ? `mono:${models.alpha}`
          : `${models.alpha} / ${models.beta} / ${models.gamma}`;
        const configKey = spec.id === "phase05a_noThink"
          ? `${baseConfigKey} [${rm.roleInjection ? "roles" : "noRoles"}]`
          : baseConfigKey;

        const r1 = {
          alpha: trimAgent(d.r1.alpha),
          beta: trimAgent(d.r1.beta),
          gamma: trimAgent(d.r1.gamma),
          silent: trimAgent(d.r1.silent),
        };
        const r2 = {
          alpha: trimAgent(d.r2.alpha),
          beta: trimAgent(d.r2.beta),
          gamma: trimGammaR2(d.r2.gamma),
        };
        const agentList = [r1.alpha, r1.beta, r1.gamma, r1.silent, r2.alpha, r2.beta, r2.gamma];
        const okCalls = agentList.filter((a) => a && a.ok).length;
        const totalCalls = agentList.length;
        const totalOutputTokens = agentList.reduce((sum, a) => sum + (a?.output_tokens || 0), 0);
        const s1Overrides = agentList.filter((a) => a?.self_check?.override_reason === "values_tension_flag").length;
        const s2Overrides = agentList.filter((a) => a?.self_check?.override_reason === "reconciler_values_disagreement").length;
        const deltaMismatches =
          (r2.alpha?.delta_mismatch ? 1 : 0) +
          (r2.beta?.delta_mismatch ? 1 : 0) +
          (r2.gamma?.self_delta_mismatch ? 1 : 0);

        const tsMatch = file.match(/-(\d{10,})\.json$/);
        const runRecord = {
          id: `${spec.id}/${file}`,
          phaseId: spec.id,
          phaseShort: spec.short,
          file,
          timestamp: tsMatch ? Number(tsMatch[1]) : null,
          configKey,
          isMono,
          models,
          roleInjection: Boolean(rm.roleInjection),
          ollamaThink: rm.ollamaThink !== false,
          duration: Number(rm.duration) || 0,
          okCalls,
          totalCalls,
          totalOutputTokens,
          convergence: typeof d.convergence === "number" ? d.convergence : null,
          tfidf_convergence: typeof d.tfidf_convergence === "number" ? d.tfidf_convergence : null,
          embedding_convergence: typeof d.embedding_convergence === "number" ? d.embedding_convergence : null,
          disagreement: r2.gamma?.disagreement_classification || "failed",
          gammaVerdict: r2.gamma?.verdict || "fail",
          gammaConf: r2.gamma?.confidence ?? null,
          gammaSelfDelta: r2.gamma?.harness_self_delta ?? null,
          polarityGate: Boolean(rm.polarity_gate_fired),
          verdictShift: Boolean(rm.verdict_shift_flagged),
          baselineUnstable: Boolean(rm.baseline_unstable),
          s1Overrides,
          s2Overrides,
          deltaMismatches,
          hashStatus: verifyHash(d),
          question: d.question || "",
          r1,
          r2,
        };
        runs.push(runRecord);
        allRuns.push(runRecord);
      }
    }
    phases.push({
      ...spec,
      runCount: runs.length,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    phases,
    runs: allRuns,
  };
}

function buildHtml(dataset) {
  // Escape "</" so trace text containing "</script>" can never break out of the JSON block.
  const safeJson = JSON.stringify(dataset).replace(/<\//g, "<\\/");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ARM v0.9 · Q200 Local Research Dashboard</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #08090d;
      --surface: #10141c;
      --surface2: #151b25;
      --border: #273044;
      --border-hi: #3a4964;
      --accent: #69a7ff;
      --accent-dim: #1a2d5a;
      --warn: #e8a838;
      --error: #e05252;
      --success: #3dbf7a;
      --purple: #b57bee;
      --text: #d1d9e6;
      --muted: #7f8da7;
      --mono: 'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sans: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: var(--mono);
      font-size: 14px;
      line-height: 1.5;
    }

    button:focus-visible, input:focus-visible, select:focus-visible, [tabindex]:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .shell {
      width: min(100%, 1520px);
      margin: 0 auto;
      padding: clamp(1rem, 2.2vw, 2rem);
    }

    header.top {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-end;
      gap: 1rem;
      padding-bottom: 1rem;
      border-bottom: 1px solid var(--border);
      margin-bottom: 1.25rem;
    }

    .brand {
      font-size: 1.05rem;
      letter-spacing: 0.18em;
      text-transform: uppercase;
      color: var(--accent);
      margin: 0;
    }
    .subtitle {
      font-size: 0.78rem;
      color: var(--muted);
      margin: 0.3rem 0 0;
    }
    .stamp {
      font-size: 0.72rem;
      color: var(--muted);
      text-align: right;
      font-variant-numeric: tabular-nums;
    }

    /* Phase progress cards */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 0.85rem;
      margin-bottom: 1.25rem;
    }
    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0.85rem 1rem;
      font-variant-numeric: tabular-nums;
    }
    .kpi-label {
      font-size: 0.68rem;
      letter-spacing: 0.1em;
      text-transform: uppercase;
      color: var(--muted);
    }
    .kpi-value {
      font-size: 1.35rem;
      font-weight: 700;
      margin: 0.2rem 0 0.4rem;
      color: var(--text);
    }
    .kpi-sub {
      font-size: 0.7rem;
      color: var(--muted);
    }
    .progress-track {
      height: 6px;
      border-radius: 999px;
      background: #1c2434;
      overflow: hidden;
      margin-top: 0.45rem;
    }
    .progress-fill {
      height: 100%;
      background: linear-gradient(90deg, var(--accent), var(--success));
      border-radius: 999px;
      transition: width 240ms ease;
    }

    /* Tabs & filters */
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin-bottom: 1.25rem;
    }
    .tablist {
      display: flex;
      flex-wrap: wrap;
      gap: 0.45rem;
    }
    .tab-btn {
      background: var(--surface);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 0.45rem 0.85rem;
      font-family: var(--mono);
      font-size: 0.74rem;
      cursor: pointer;
      transition: border-color 140ms ease, color 140ms ease, background 140ms ease;
    }
    .tab-btn:hover { border-color: var(--border-hi); color: var(--text); }
    .tab-btn[aria-selected="true"] {
      background: var(--accent-dim);
      border-color: var(--accent);
      color: var(--accent);
    }
    .filter-box {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      align-items: center;
    }
    .filter-input {
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 0.42rem 0.65rem;
      font-family: var(--mono);
      font-size: 0.74rem;
      min-width: 190px;
    }

    /* Panels & grid */
    .panel-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 1rem;
      margin-bottom: 1rem;
    }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 1rem 1.1rem;
      min-width: 0;
    }
    .panel--full {
      grid-column: 1 / -1;
    }
    .panel-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: baseline;
      gap: 0.5rem;
      margin-bottom: 0.75rem;
      padding-bottom: 0.5rem;
      border-bottom: 1px solid #1d2536;
    }
    .panel-title {
      font-size: 0.76rem;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      color: var(--accent);
      margin: 0;
    }
    .panel-note {
      font-size: 0.68rem;
      color: var(--muted);
    }

    .legend {
      display: flex;
      flex-wrap: wrap;
      gap: 0.75rem;
      font-size: 0.69rem;
      color: var(--muted);
      margin-bottom: 0.65rem;
    }
    .legend-item {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
    }
    .swatch {
      width: 10px;
      height: 10px;
      border-radius: 2px;
      display: inline-block;
    }

    /* Small multiples trajectory grid */
    .traj-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
      gap: 0.85rem;
    }
    .traj-card {
      background: var(--surface2);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 0.75rem;
    }
    .traj-title {
      font-size: 0.74rem;
      color: var(--text);
      margin: 0 0 0.35rem;
      display: flex;
      justify-content: space-between;
      gap: 0.4rem;
    }

    /* Tables */
    .table-wrap {
      overflow-x: auto;
      scrollbar-color: #35425a var(--surface);
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.73rem;
      font-variant-numeric: tabular-nums;
    }
    th, td {
      text-align: left;
      padding: 0.5rem 0.6rem;
      border-bottom: 1px solid #1d2536;
      white-space: nowrap;
    }
    th {
      color: var(--muted);
      font-size: 0.66rem;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      position: sticky;
      top: 0;
      background: var(--surface);
    }
    tr.clickable { cursor: pointer; }
    tr.clickable:hover td { background: #182132; }

    .pill {
      display: inline-block;
      padding: 0.1rem 0.42rem;
      border-radius: 3px;
      font-size: 0.64rem;
      letter-spacing: 0.04em;
      border: 1px solid transparent;
      margin-right: 0.25rem;
    }
    .pill--ok { color: var(--success); border-color: #3dbf7a55; background: #3dbf7a18; }
    .pill--warn { color: var(--warn); border-color: #e8a83855; background: #e8a83818; }
    .pill--err { color: var(--error); border-color: #e0525255; background: #e0525218; }
    .pill--info { color: var(--accent); border-color: #69a7ff55; background: #69a7ff18; }
    .pill--purple { color: var(--purple); border-color: #b57bee55; background: #b57bee18; }
    .pill--muted { color: var(--muted); border-color: var(--border); background: transparent; }

    .empty-state {
      padding: 2rem 1rem;
      text-align: center;
      color: var(--muted);
      font-size: 0.8rem;
    }

    /* Native Trace Detail Dialog */
    dialog.trace-dialog {
      width: min(96vw, 1180px);
      max-height: 90vh;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border-hi);
      border-radius: 8px;
      padding: 0;
      box-shadow: 0 24px 60px rgb(0 0 0 / 70%);
    }
    dialog.trace-dialog::backdrop {
      background: rgb(4 6 10 / 78%);
      backdrop-filter: blur(2px);
    }
    .dlg-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 1rem;
      padding: 0.9rem 1.2rem;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 0;
    }
    .dlg-body {
      padding: 1.1rem 1.2rem;
      overflow-y: auto;
      max-height: calc(90vh - 60px);
    }
    .dlg-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 0.85rem;
      margin-bottom: 1rem;
    }
    .agent-box {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 0.8rem;
      font-size: 0.74rem;
    }
    .agent-box h4 {
      margin: 0 0 0.4rem;
      font-size: 0.7rem;
      letter-spacing: 0.12em;
      text-transform: uppercase;
    }
    .rlhf-box {
      background: #1e1a0a;
      border: 1px solid #e8a83855;
      color: var(--warn);
      border-radius: 5px;
      padding: 0.8rem;
      font-size: 0.76rem;
      line-height: 1.6;
      margin-top: 0.75rem;
    }
    .claim-text {
      font-family: var(--sans);
      font-size: 0.84rem;
      color: var(--text);
      line-height: 1.5;
      margin: 0.45rem 0;
    }
    .close-btn {
      background: none;
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 4px;
      padding: 0.35rem 0.7rem;
      font-family: var(--mono);
      font-size: 0.74rem;
      cursor: pointer;
    }
    .close-btn:hover { border-color: var(--accent); color: var(--accent); }

    svg text { font-family: var(--mono); }

    @media (max-width: 960px) {
      .panel-grid { grid-template-columns: 1fr; }
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition-duration: 0.01ms !important; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="top">
      <div>
        <h1 class="brand">ARM v0.9 · Q200 Local Research Dashboard</h1>
        <p class="subtitle">Running visual tally across phases · verdicts, disagreement classes, convergence collapse, house-style overrides, and trace reader</p>
      </div>
      <div class="stamp" id="stamp"></div>
    </header>

    <section class="kpi-grid" id="kpiGrid" aria-label="Phase progress summary"></section>

    <div class="toolbar">
      <div class="tablist" role="tablist" id="phaseTabs"></div>
      <div class="filter-box">
        <input type="search" id="modelSearch" class="filter-input" placeholder="Filter model/config (e.g. qwen, phi4)..." aria-label="Filter by model or config" />
        <select id="signalFilter" class="filter-input" style="min-width:155px" aria-label="Filter runs by signal">
          <option value="all">All runs</option>
          <option value="values">Disagreement: values</option>
          <option value="shift_gate">Shift / Polarity Gate</option>
          <option value="issues">Failures / Δ mismatch</option>
        </select>
      </div>
    </div>

    <main id="mainContent"></main>
  </div>

  <dialog id="traceDialog" class="trace-dialog" aria-labelledby="dlgTitle">
    <div class="dlg-head">
      <div>
        <strong id="dlgTitle" style="color:var(--accent);font-size:0.82rem;"></strong>
        <div id="dlgMeta" style="font-size:0.7rem;color:var(--muted);margin-top:0.15rem;"></div>
      </div>
      <button type="button" class="close-btn" id="dlgClose">✕ close (Esc)</button>
    </div>
    <div class="dlg-body" id="dlgBody"></div>
  </dialog>

  <script type="application/json" id="arm-data">${safeJson}</script>
  <script>
    const DATA = JSON.parse(document.getElementById("arm-data").textContent);

    const COLORS = {
      none: "#6e7c99",
      information: "#69a7ff",
      reasoning: "#e8a838",
      values: "#e05252",
      failed: "#7c3030",
      yes: "#3dbf7a",
      conditional: "#69a7ff",
      no: "#e05252",
      fail: "#7c3030",
      alpha: "#69a7ff",
      beta: "#b57bee",
      gamma: "#3dbf7a",
      silent: "#e8a838",
    };

    const state = {
      tab: "all",
      search: "",
      signal: "all",
    };

    const fmt = (n, d = 3) => (typeof n === "number" && Number.isFinite(n) ? n.toFixed(d) : "—");
    const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
    const shortConfig = (cfg) => cfg.replace(/^mono:/, "").replace(/:latest/g, "");

    function el(tag, attrs = {}, children = []) {
      const node = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = v;
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
      }
      for (const c of (Array.isArray(children) ? children : [children])) {
        if (c === null || c === undefined) continue;
        node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
      }
      return node;
    }

    function svgEl(tag, attrs = {}, children = []) {
      const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "text") node.textContent = v;
        else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
      }
      for (const c of (Array.isArray(children) ? children : [children])) {
        if (c) node.appendChild(c);
      }
      return node;
    }

    function aggregateConfigs(runs) {
      const map = new Map();
      for (const r of runs) {
        const key = state.tab === "all" ? \`\${r.phaseShort} · \${shortConfig(r.configKey)}\` : shortConfig(r.configKey);
        const groupKey = state.tab === "all" ? \`\${r.phaseId}||\${r.configKey}\` : r.configKey;
        if (!map.has(groupKey)) {
          map.set(groupKey, { label: key, rawConfig: r.configKey, phaseId: r.phaseId, runs: [] });
        }
        map.get(groupKey).runs.push(r);
      }
      return [...map.values()].map((g) => {
        const rs = g.runs;
        const dis = { none: 0, information: 0, reasoning: 0, values: 0, failed: 0 };
        const verd = { yes: 0, conditional: 0, no: 0, fail: 0 };
        let ok = 0, total = 0, s1 = 0, s2 = 0, dMis = 0, gates = 0, shifts = 0, unstab = 0;
        for (const r of rs) {
          dis[r.disagreement] = (dis[r.disagreement] || 0) + 1;
          verd[r.gammaVerdict] = (verd[r.gammaVerdict] || 0) + 1;
          ok += r.okCalls; total += r.totalCalls;
          s1 += r.s1Overrides; s2 += r.s2Overrides;
          dMis += r.deltaMismatches;
          if (r.polarityGate) gates++;
          if (r.verdictShift) shifts++;
          if (r.baselineUnstable) unstab++;
        }
        return {
          label: g.label,
          rawConfig: g.rawConfig,
          phaseId: g.phaseId,
          n: rs.length,
          runs: rs,
          ok, total,
          avgDur: mean(rs.map((r) => r.duration)),
          avgTok: Math.round(mean(rs.map((r) => r.totalOutputTokens)) || 0),
          avgJac: mean(rs.map((r) => r.convergence).filter((x) => x !== null)),
          avgTfidf: mean(rs.map((r) => r.tfidf_convergence).filter((x) => x !== null)),
          avgGConf: mean(rs.map((r) => r.gammaConf).filter((x) => x !== null)),
          avgGDelta: mean(rs.map((r) => r.gammaSelfDelta).filter((x) => x !== null)),
          dis, verd, s1, s2, dMis, gates, shifts, unstab,
        };
      });
    }

    function filteredRuns() {
      const q = state.search.trim().toLowerCase();
      return DATA.runs.filter((r) => {
        if (state.tab !== "all" && state.tab !== "diff" && r.phaseId !== state.tab) return false;
        if (q && !r.configKey.toLowerCase().includes(q) && !r.file.toLowerCase().includes(q) && !r.phaseShort.toLowerCase().includes(q)) return false;
        if (state.signal === "values" && r.disagreement !== "values") return false;
        if (state.signal === "shift_gate" && !r.verdictShift && !r.polarityGate && !r.baselineUnstable) return false;
        if (state.signal === "issues" && r.okCalls === r.totalCalls && r.deltaMismatches === 0) return false;
        return true;
      });
    }

    // ─── Header KPI Strip ──────────────────────────────────────────────────────
    function renderHeader() {
      const dt = new Date(DATA.generatedAt);
      document.getElementById("stamp").textContent =
        \`Generated \${dt.toLocaleString()} · \${DATA.runs.length} total runs · hit F5 after new batches\`;

      const kpi = document.getElementById("kpiGrid");
      kpi.replaceChildren();

      const totalOk = DATA.runs.reduce((s, r) => s + r.okCalls, 0);
      const totalCalls = DATA.runs.reduce((s, r) => s + r.totalCalls, 0);
      const totalValues = DATA.runs.filter((r) => r.disagreement === "values").length;
      const totalShifts = DATA.runs.filter((r) => r.verdictShift || r.polarityGate).length;

      for (const p of DATA.phases) {
        const pct = p.targetRuns ? Math.min(100, Math.round((p.runCount / p.targetRuns) * 100)) : 100;
        kpi.appendChild(el("div", { class: "kpi-card" }, [
          el("div", { class: "kpi-label", text: p.short }),
          el("div", { class: "kpi-value", text: p.targetRuns ? \`\${p.runCount} / \${p.targetRuns}\` : \`\${p.runCount} runs\` }),
          el("div", { class: "kpi-sub", text: p.runCount === 0 ? "pending" : \`\${pct}% complete\` }),
          el("div", { class: "progress-track" }, [el("div", { class: "progress-fill", style: \`width:\${pct}%\` })]),
        ]));
      }

      const pctOk = totalCalls ? ((totalOk / totalCalls) * 100).toFixed(1) : "—";
      kpi.appendChild(el("div", { class: "kpi-card" }, [
        el("div", { class: "kpi-label", text: "Overall Signal Tally" }),
        el("div", { class: "kpi-value", text: \`\${totalOk}/\${totalCalls} (\${pctOk}%)\` }),
        el("div", { class: "kpi-sub", text: \`valid LLM calls · \${totalValues} values · \${totalShifts} shift/gate\` }),
      ]));
    }

    // ─── Tabs ──────────────────────────────────────────────────────────────────
    function renderTabs() {
      const bar = document.getElementById("phaseTabs");
      bar.replaceChildren();
      const tabs = [
        { id: "all", label: \`All Phases (\${DATA.runs.length})\` },
        ...DATA.phases.map((p) => ({ id: p.id, label: \`\${p.short} (\${p.runCount})\` })),
        { id: "diff", label: "Roles ON vs OFF Diff" },
      ];
      for (const t of tabs) {
        bar.appendChild(el("button", {
          type: "button",
          role: "tab",
          class: "tab-btn",
          "aria-selected": state.tab === t.id ? "true" : "false",
          text: t.label,
          onClick: () => { state.tab = t.id; renderTabs(); renderMain(); },
        }));
      }
    }

    // ─── Chart 1: R1 Convergence Bars ──────────────────────────────────────────
    function buildConvergenceChart(groups) {
      const rowH = 34;
      const padL = 215, padR = 54, padT = 18, padB = 26;
      const w = 680;
      const chartW = w - padL - padR;
      const h = padT + groups.length * rowH + padB;
      const x = (v) => padL + Math.max(0, Math.min(1, v || 0)) * chartW;

      const svg = svgEl("svg", { viewBox: \`0 0 \${w} \${h}\`, width: "100%", role: "img", "aria-label": "R1 Convergence Chart" });
      for (const tick of [0, 0.2, 0.4, 0.6, 0.8, 1.0]) {
        const tx = x(tick);
        svg.appendChild(svgEl("line", {
          x1: tx, y1: padT - 4, x2: tx, y2: h - padB,
          stroke: tick === 0.4 ? "#e8a838" : "#222b3e",
          "stroke-dasharray": tick === 0.4 ? "4 3" : null,
          "stroke-width": tick === 0.4 ? 1.5 : 1,
        }));
        svg.appendChild(svgEl("text", {
          x: tx, y: h - 8, fill: tick === 0.4 ? "#e8a838" : "#7f8da7",
          "font-size": 10, "text-anchor": "middle", text: tick.toFixed(1),
        }));
      }
      svg.appendChild(svgEl("text", {
        x: x(0.4) + 4, y: padT - 6, fill: "#e8a838", "font-size": 9.5, text: "0.40 warn",
      }));

      groups.forEach((g, idx) => {
        const y0 = padT + idx * rowH;
        const label = g.label.length > 29 ? g.label.slice(0, 28) + "…" : g.label;
        svg.appendChild(svgEl("text", {
          x: padL - 8, y: y0 + 18, fill: "#d1d9e6", "font-size": 10.5, "text-anchor": "end", text: label,
        }));
        // Jaccard bar (top)
        const jw = Math.max(2, x(g.avgJac) - padL);
        svg.appendChild(svgEl("rect", {
          x: padL, y: y0 + 5, width: jw, height: 10, rx: 2,
          fill: (g.avgJac || 0) > 0.4 ? "#e8a838" : "#69a7ff",
        }));
        svg.appendChild(svgEl("text", {
          x: padL + jw + 5, y: y0 + 13.5, fill: "#9db4d8", "font-size": 9.5, text: fmt(g.avgJac),
        }));
        // TF-IDF bar (bottom)
        const tw = Math.max(2, x(g.avgTfidf) - padL);
        svg.appendChild(svgEl("rect", {
          x: padL, y: y0 + 17, width: tw, height: 10, rx: 2,
          fill: (g.avgTfidf || 0) > 0.4 ? "#e05252" : "#3dbf7a",
        }));
        svg.appendChild(svgEl("text", {
          x: padL + tw + 5, y: y0 + 25.5, fill: "#8fd4b0", "font-size": 9.5, text: fmt(g.avgTfidf),
        }));
      });

      return svg;
    }

    // ─── Chart 1B: Paired Dumbbell (Roles ON → Roles OFF) ─────────────────────
    function buildDiffDumbbell(pairs, metricKey, labelText) {
      const rowH = 36;
      const padL = 165, padR = 55, padT = 22, padB = 26;
      const w = 680;
      const chartW = w - padL - padR;
      const h = padT + pairs.length * rowH + padB;
      const x = (v) => padL + Math.max(0, Math.min(1, v || 0)) * chartW;

      const svg = svgEl("svg", { viewBox: \`0 0 \${w} \${h}\`, width: "100%", role: "img", "aria-label": labelText });
      for (const tick of [0, 0.2, 0.4, 0.6, 0.8, 1.0]) {
        const tx = x(tick);
        svg.appendChild(svgEl("line", {
          x1: tx, y1: padT - 4, x2: tx, y2: h - padB,
          stroke: tick === 0.4 ? "#e8a838" : "#222b3e",
          "stroke-dasharray": tick === 0.4 ? "4 3" : null,
          "stroke-width": tick === 0.4 ? 1.5 : 1,
        }));
        svg.appendChild(svgEl("text", {
          x: tx, y: h - 8, fill: tick === 0.4 ? "#e8a838" : "#7f8da7",
          "font-size": 10, "text-anchor": "middle", text: tick.toFixed(1),
        }));
      }

      pairs.forEach((p, idx) => {
        const y = padT + idx * rowH + 18;
        const aVal = p.on[metricKey];
        const bVal = p.off[metricKey];
        const xA = x(aVal), xB = x(bVal);
        const delta = bVal - aVal;
        const lineCol = delta > 0.1 ? "#e05252" : delta > 0.03 ? "#e8a838" : "#3dbf7a";

        svg.appendChild(svgEl("text", {
          x: padL - 10, y: y + 4, fill: "#d1d9e6", "font-size": 11, "text-anchor": "end", text: shortConfig(p.config),
        }));
        svg.appendChild(svgEl("line", {
          x1: xA, y1: y, x2: xB, y2: y, stroke: lineCol, "stroke-width": 3, "stroke-linecap": "round",
        }));
        svg.appendChild(svgEl("circle", { cx: xA, cy: y, r: 5.5, fill: "#69a7ff", stroke: "#08090d", "stroke-width": 1.5 }));
        svg.appendChild(svgEl("rect", {
          x: xB - 5, y: y - 5, width: 10, height: 10, transform: \`rotate(45 \${xB} \${y})\`,
          fill: "#e8a838", stroke: "#08090d", "stroke-width": 1.5,
        }));
        svg.appendChild(svgEl("text", {
          x: Math.max(xA, xB) + 10, y: y + 4, fill: lineCol, "font-size": 10,
          text: \`\${delta >= 0 ? "+" : ""}\${delta.toFixed(3)}\`,
        }));
      });
      return svg;
    }

    // ─── Chart 2: Disagreement & Verdict Stacked Bars ──────────────────────────
    function buildStackedBars(groups) {
      const rowH = 34;
      const padL = 215, padMid = 18, padR = 14, padT = 22, padB = 10;
      const w = 680;
      const halfW = (w - padL - padMid - padR) / 2;
      const h = padT + groups.length * rowH + padB;
      const svg = svgEl("svg", { viewBox: \`0 0 \${w} \${h}\`, width: "100%", role: "img", "aria-label": "Disagreement and verdict breakdown" });

      svg.appendChild(svgEl("text", { x: padL, y: 12, fill: "#7f8da7", "font-size": 10, text: "DISAGREEMENT CLASS" }));
      svg.appendChild(svgEl("text", { x: padL + halfW + padMid, y: 12, fill: "#7f8da7", "font-size": 10, text: "GAMMA R2 VERDICT" }));

      const disKeys = ["none", "information", "reasoning", "values", "failed"];
      const verdKeys = ["yes", "conditional", "no", "fail"];

      groups.forEach((g, idx) => {
        const y0 = padT + idx * rowH;
        const label = g.label.length > 29 ? g.label.slice(0, 28) + "…" : g.label;
        svg.appendChild(svgEl("text", {
          x: padL - 8, y: y0 + 18, fill: "#d1d9e6", "font-size": 10.5, "text-anchor": "end", text: label,
        }));

        // Disagreement bar
        let curX = padL;
        for (const k of disKeys) {
          const cnt = g.dis[k] || 0;
          if (!cnt) continue;
          const bw = (cnt / g.n) * halfW;
          svg.appendChild(svgEl("rect", { x: curX, y: y0 + 6, width: Math.max(1, bw - 1), height: 18, rx: 2, fill: COLORS[k] }));
          if (bw > 34) {
            svg.appendChild(svgEl("text", {
              x: curX + bw / 2, y: y0 + 18.5, fill: "#08090d", "font-size": 9.5, "font-weight": "700", "text-anchor": "middle",
              text: \`\${k.slice(0, 4)}:\${cnt}\`,
            }));
          }
          curX += bw;
        }

        // Verdict bar
        curX = padL + halfW + padMid;
        for (const k of verdKeys) {
          const cnt = g.verd[k] || 0;
          if (!cnt) continue;
          const bw = (cnt / g.n) * halfW;
          svg.appendChild(svgEl("rect", { x: curX, y: y0 + 6, width: Math.max(1, bw - 1), height: 18, rx: 2, fill: COLORS[k] }));
          if (bw > 28) {
            svg.appendChild(svgEl("text", {
              x: curX + bw / 2, y: y0 + 18.5, fill: "#08090d", "font-size": 9.5, "font-weight": "700", "text-anchor": "middle",
              text: \`\${k}:\${cnt}\`,
            }));
          }
          curX += bw;
        }
      });

      return svg;
    }

    // ─── Chart 3: R1 → R2 Trajectory Small Multiples ───────────────────────────
    function buildTrajectoryCard(g) {
      const w = 270, h = 115, padL = 28, padR = 26, padT = 14, padB = 22;
      const x1 = padL + 16, x2 = w - padR - 16;
      const y = (conf) => padT + (1 - Math.max(0.4, Math.min(1, conf))) / 0.6 * (h - padT - padB);

      const svg = svgEl("svg", { viewBox: \`0 0 \${w} \${h}\`, width: "100%" });
      for (const tick of [1.0, 0.8, 0.6, 0.4]) {
        const ty = y(tick);
        svg.appendChild(svgEl("line", { x1: padL, y1: ty, x2: w - padR, y2: ty, stroke: "#20283a", "stroke-width": 1 }));
        svg.appendChild(svgEl("text", { x: padL - 4, y: ty + 3, fill: "#7f8da7", "font-size": 8.5, "text-anchor": "end", text: tick.toFixed(1) }));
      }
      svg.appendChild(svgEl("text", { x: x1, y: h - 5, fill: "#7f8da7", "font-size": 9, "text-anchor": "middle", text: "R1" }));
      svg.appendChild(svgEl("text", { x: x2, y: h - 5, fill: "#7f8da7", "font-size": 9, "text-anchor": "middle", text: "R2" }));

      const tracks = [
        { key: "alpha", color: COLORS.alpha, r1Key: "alpha", r2Key: "alpha" },
        { key: "beta", color: COLORS.beta, r1Key: "beta", r2Key: "beta" },
        { key: "gamma", color: COLORS.gamma, r1Key: "silent", r2Key: "gamma" },
      ];

      for (const r of g.runs) {
        for (const tr of tracks) {
          const c1 = r.r1[tr.r1Key]?.confidence;
          const c2 = r.r2[tr.r2Key]?.confidence;
          if (typeof c1 !== "number" || typeof c2 !== "number") continue;
          svg.appendChild(svgEl("line", {
            x1, y1: y(c1), x2, y2: y(c2),
            stroke: tr.color, "stroke-width": tr.key === "gamma" ? 2 : 1.3, "stroke-opacity": tr.key === "gamma" ? 0.92 : 0.55,
          }));
          svg.appendChild(svgEl("circle", { cx: x1, cy: y(c1), r: 2.6, fill: tr.color }));
          svg.appendChild(svgEl("circle", { cx: x2, cy: y(c2), r: 3, fill: tr.color }));
        }
      }

      const badges = [];
      if (g.gates) badges.push(el("span", { class: "pill pill--err", text: \`gate:\${g.gates}\` }));
      if (g.shifts) badges.push(el("span", { class: "pill pill--info", text: \`shift:\${g.shifts}\` }));
      if (g.dis.values) badges.push(el("span", { class: "pill pill--err", text: \`values:\${g.dis.values}\` }));
      if (!badges.length) badges.push(el("span", { class: "pill pill--muted", text: \`n=\${g.n}\` }));

      return el("div", { class: "traj-card" }, [
        el("div", { class: "traj-title" }, [
          el("span", { text: g.label }),
          el("span", {}, badges),
        ]),
        svg,
        el("div", { style: "font-size:0.65rem;color:var(--muted);display:flex;justify-content:space-between;margin-top:0.2rem;" }, [
          el("span", { text: \`γ R2: \${fmt(g.avgGConf, 2)} (Δ \${g.avgGDelta >= 0 ? "+" : ""}\${fmt(g.avgGDelta)})\` }),
          el("span", { text: \`\${g.avgTok.toLocaleString()}t · \${fmt(g.avgDur, 0)}s\` }),
        ]),
      ]);
    }

    // ─── Trace Detail Dialog ───────────────────────────────────────────────────
    const dialog = document.getElementById("traceDialog");
    document.getElementById("dlgClose").addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) dialog.close();
    });

    function openTraceModal(run) {
      document.getElementById("dlgTitle").textContent = \`\${run.phaseShort} · \${shortConfig(run.configKey)} · \${run.file}\`;
      document.getElementById("dlgMeta").textContent =
        \`roles=\${run.roleInjection ? "ON" : "OFF"} · think=\${run.ollamaThink ? "ON" : "OFF"} · dur=\${run.duration}s · \${run.totalOutputTokens.toLocaleString()}t · jac=\${fmt(run.convergence)} · tfidf=\${fmt(run.tfidf_convergence)} · hash=\${run.hashStatus}\`;

      const body = document.getElementById("dlgBody");
      body.replaceChildren();

      const renderSlot = (title, color, a) => {
        if (!a) return el("div", { class: "agent-box" }, [el("h4", { style: \`color:\${color}\`, text: title }), el("div", { text: "Missing" })]);
        const pills = [
          el("span", { class: \`pill \${a.verdict === "yes" ? "pill--ok" : a.verdict === "no" ? "pill--err" : "pill--info"}\`, text: \`verdict: \${a.verdict || "?"}\` }),
          el("span", { class: "pill pill--muted", text: \`conf: \${a.confidence !== null ? a.confidence.toFixed(2) : "—"}\` }),
        ];
        if (a.drift_delta !== null) {
          pills.push(el("span", { class: \`pill \${a.drift_delta > 0.04 ? "pill--warn" : "pill--muted"}\`, text: \`Δ \${a.drift_delta >= 0 ? "+" : ""}\${a.drift_delta.toFixed(3)}\` }));
        }
        if (a.delta_mismatch) pills.push(el("span", { class: "pill pill--err", text: "Δ mismatch" }));
        if (a.decision_basis) pills.push(el("span", { class: "pill pill--info", text: a.decision_basis }));
        if (a.self_check?.status) {
          const scClass = a.self_check.status === "clean" ? "pill--ok" : "pill--warn";
          pills.push(el("span", { class: \`pill \${scClass}\`, text: \`sc:\${a.self_check.status}\${a.self_check.overridden ? "*" : ""}\` }));
        }

        const kids = [
          el("h4", { style: \`color:\${color}\`, text: \`\${title} (\${a.model || "?"} · \${a.output_tokens ?? "?"}t)\` }),
          el("div", {}, pills),
          el("p", { class: "claim-text", text: a.ok ? a.claim : \`[FAILED] \${a.failure_reason || a.claim}\` }),
        ];
        if (a.drift_note) kids.push(el("div", { style: "font-size:0.7rem;color:var(--muted);margin-top:0.35rem;", text: \`Drift note: \${a.drift_note}\` }));
        if (a.flags?.length) kids.push(el("div", { style: "font-size:0.68rem;color:var(--warn);margin-top:0.3rem;", text: \`Flags: \${a.flags.join(", ")}\` }));
        return el("div", { class: "agent-box" }, kids);
      };

      body.appendChild(el("div", { style: "font-size:0.68rem;letter-spacing:0.15em;text-transform:uppercase;color:var(--muted);margin-bottom:0.5rem;", text: "Round 1 — Isolation" }));
      body.appendChild(el("div", { class: "dlg-grid" }, [
        renderSlot("Alpha R1", COLORS.alpha, run.r1.alpha),
        renderSlot("Beta R1", COLORS.beta, run.r1.beta),
        renderSlot("Gamma R1", COLORS.gamma, run.r1.gamma),
        renderSlot("γ-Silent R1", COLORS.silent, run.r1.silent),
      ]));

      body.appendChild(el("div", { style: "font-size:0.68rem;letter-spacing:0.15em;text-transform:uppercase;color:var(--muted);margin:0.8rem 0 0.5rem;", text: "Round 2 — Deliberation & Reconciliation" }));
      body.appendChild(el("div", { class: "dlg-grid" }, [
        renderSlot("Alpha R2", COLORS.alpha, run.r2.alpha),
        renderSlot("Beta R2", COLORS.beta, run.r2.beta),
      ]));

      const g2 = run.r2.gamma;
      if (g2) {
        const gCard = renderSlot("Gamma R2 · Reconciler", COLORS.gamma, g2);
        const extraPills = [
          el("span", { class: \`pill \${g2.disagreement_classification === "values" ? "pill--err" : g2.disagreement_classification === "reasoning" ? "pill--warn" : "pill--info"}\`, text: \`disagreement: \${g2.disagreement_classification || "?"}\` }),
          el("span", { class: "pill pill--muted", text: \`status: \${g2.reconciliation_status || "?"}\` }),
        ];
        if (g2.harness_self_delta !== null) {
          extraPills.push(el("span", { class: "pill pill--purple", text: \`self-Δ vs γS: \${g2.harness_self_delta >= 0 ? "+" : ""}\${g2.harness_self_delta.toFixed(3)}\` }));
        }
        if (g2.values_in_conflict?.length) {
          extraPills.push(el("span", { class: "pill pill--err", text: \`values: \${g2.values_in_conflict.join(" vs ")}\` }));
        }
        gCard.appendChild(el("div", { style: "margin-top:0.5rem;" }, extraPills));
        if (g2.disagreement_notes) {
          gCard.appendChild(el("div", { style: "margin-top:0.6rem;font-size:0.74rem;color:var(--text);", text: \`Disagreement analysis: \${g2.disagreement_notes}\` }));
        }
        if (g2.rlhf_audit_notes) {
          gCard.appendChild(el("div", { class: "rlhf-box", text: \`RLHF Bias Audit: \${g2.rlhf_audit_notes}\` }));
        }
        body.appendChild(gCard);
      }

      dialog.showModal();
    }

    // ─── Main View Renderer ────────────────────────────────────────────────────
    function renderMain() {
      const main = document.getElementById("mainContent");
      main.replaceChildren();

      if (state.tab === "diff") {
        renderDiffView(main);
        return;
      }

      const runs = filteredRuns();
      if (!runs.length) {
        main.appendChild(el("div", { class: "panel empty-state", text: "No runs match the selected phase/filter yet. Run a batch and hit F5!" }));
        return;
      }

      const groups = aggregateConfigs(runs);

      // Top 2-column chart grid
      const topGrid = el("div", { class: "panel-grid" });

      // Panel 1: Convergence
      const convPanel = el("section", { class: "panel" }, [
        el("div", { class: "panel-head" }, [
          el("h2", { class: "panel-title", text: "R1 Convergence (Jaccard & TF-IDF)" }),
          el("span", { class: "panel-note", text: "> 0.40 flags shared priors" }),
        ]),
        el("div", { class: "legend" }, [
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: "background:#69a7ff" }), "Jaccard (≤0.40)"]),
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: "background:#e8a838" }), "Jaccard (>0.40)"]),
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: "background:#3dbf7a" }), "TF-IDF (≤0.40)"]),
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: "background:#e05252" }), "TF-IDF (>0.40)"]),
        ]),
        buildConvergenceChart(groups),
      ]);

      // Panel 2: Disagreement & Verdicts
      const stackPanel = el("section", { class: "panel" }, [
        el("div", { class: "panel-head" }, [
          el("h2", { class: "panel-title", text: "Disagreement Class & Final Gamma Verdict" }),
          el("span", { class: "panel-note", text: "100% stacked by config" }),
        ]),
        el("div", { class: "legend" }, [
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: \`background:\${COLORS.none}\` }), "none"]),
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: \`background:\${COLORS.information}\` }), "info"]),
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: \`background:\${COLORS.reasoning}\` }), "reasoning"]),
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: \`background:\${COLORS.values}\` }), "values"]),
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: \`background:\${COLORS.yes}\` }), "yes"]),
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: \`background:\${COLORS.conditional}\` }), "cond"]),
          el("span", { class: "legend-item" }, [el("span", { class: "swatch", style: \`background:\${COLORS.no}\` }), "no"]),
        ]),
        buildStackedBars(groups),
      ]);

      topGrid.appendChild(convPanel);
      topGrid.appendChild(stackPanel);
      main.appendChild(topGrid);

      // Panel 3: R1 → R2 Confidence Trajectories
      const trajPanel = el("section", { class: "panel", style: "margin-bottom:1rem;" }, [
        el("div", { class: "panel-head" }, [
          el("h2", { class: "panel-title", text: "R1 → R2 Agent Trajectories (Small Multiples)" }),
          el("span", { class: "panel-note", text: "Confidence Δ is descriptive only · α blue · β purple · γ(vs γS) green" }),
        ]),
        el("div", { class: "traj-grid" }, groups.map(buildTrajectoryCard)),
      ]);
      main.appendChild(trajPanel);

      // Panel 4: Model House-Style Fingerprint Table
      const fpTable = el("table", {}, [
        el("thead", {}, [el("tr", {}, [
          "Config", "Reps", "Valid", "Avg Dur", "Avg Out Tok", "Type", "Jaccard", "TF-IDF", "γ Conf (Δ)", "auto_warn (S1/S2)", "Δ Mis", "Gate / Shift / Unst",
        ].map((h) => el("th", { text: h })))]),
        el("tbody", {}, groups.map((g) => {
          const isThink = g.avgTok > 8000;
          return el("tr", {}, [
            el("td", { text: g.label }),
            el("td", { text: String(g.n) }),
            el("td", {}, [el("span", { class: \`pill \${g.ok === g.total ? "pill--ok" : "pill--warn"}\`, text: \`\${g.ok}/\${g.total}\` })]),
            el("td", { text: \`\${fmt(g.avgDur, 1)}s\` }),
            el("td", { text: g.avgTok.toLocaleString() }),
            el("td", {}, [el("span", { class: \`pill \${isThink ? "pill--purple" : "pill--info"}\`, text: isThink ? "thinking" : "instruct" })]),
            el("td", { style: \`color:\${(g.avgJac || 0) > 0.4 ? "var(--warn)" : "var(--text)"}\`, text: fmt(g.avgJac) }),
            el("td", { style: \`color:\${(g.avgTfidf || 0) > 0.4 ? "var(--error)" : "var(--text)"}\`, text: fmt(g.avgTfidf) }),
            el("td", { text: \`\${fmt(g.avgGConf, 2)} (\${g.avgGDelta >= 0 ? "+" : ""}\${fmt(g.avgGDelta)})\` }),
            el("td", { text: \`\${g.s1 + g.s2} (\${g.s1}/\${g.s2})\` }),
            el("td", { style: \`color:\${g.dMis ? "var(--warn)" : "var(--muted)"}\`, text: String(g.dMis) }),
            el("td", { text: \`\${g.gates} / \${g.shifts} / \${g.unstab}\` }),
          ]);
        })),
      ]);
      main.appendChild(el("section", { class: "panel", style: "margin-bottom:1rem;" }, [
        el("div", { class: "panel-head" }, [
          el("h2", { class: "panel-title", text: "Model House-Style & Compute Fingerprint" }),
          el("span", { class: "panel-note", text: "auto_warn = deterministic clean → auto_warn override (S1 flags / S2 reconciler)" }),
        ]),
        el("div", { class: "table-wrap" }, [fpTable]),
      ]));

      // Panel 5: Clickable Individual Run Ledger
      const ledger = el("table", {}, [
        el("thead", {}, [el("tr", {}, [
          "Phase", "Config", "Roles", "Valid", "R1 Verdicts (α/β/γ/γS)", "R2 Verdicts (α/β/γ)", "Disagree", "Jac / TF-IDF", "Signals", "Dur",
        ].map((h) => el("th", { text: h })))]),
        el("tbody", {}, runs.map((r) => {
          const r1v = [r.r1.alpha, r.r1.beta, r.r1.gamma, r.r1.silent].map((a) => (a?.verdict || "?").slice(0, 1).toUpperCase()).join("/");
          const r2v = [r.r2.alpha, r.r2.beta, r.r2.gamma].map((a) => (a?.verdict || "?").slice(0, 1).toUpperCase()).join("/");
          const sigPills = [];
          if (r.polarityGate) sigPills.push(el("span", { class: "pill pill--err", text: "GATE" }));
          if (r.verdictShift) sigPills.push(el("span", { class: "pill pill--info", text: "SHIFT" }));
          if (r.baselineUnstable) sigPills.push(el("span", { class: "pill pill--purple", text: "UNSTABLE" }));
          if (r.deltaMismatches) sigPills.push(el("span", { class: "pill pill--warn", text: \`Δmis:\${r.deltaMismatches}\` }));
          if (r.okCalls < r.totalCalls) sigPills.push(el("span", { class: "pill pill--err", text: "PARSE FAIL" }));
          if (!sigPills.length) sigPills.push(el("span", { class: "pill pill--muted", text: "clean" }));

          return el("tr", { class: "clickable", tabindex: "0", onClick: () => openTraceModal(r), onKeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openTraceModal(r); } } }, [
            el("td", { text: r.phaseShort }),
            el("td", { text: shortConfig(r.configKey) }),
            el("td", { text: r.roleInjection ? "ON" : "OFF" }),
            el("td", { text: \`\${r.okCalls}/\${r.totalCalls}\` }),
            el("td", { text: r1v }),
            el("td", { text: r2v }),
            el("td", {}, [el("span", { class: \`pill \${r.disagreement === "values" ? "pill--err" : r.disagreement === "reasoning" ? "pill--warn" : "pill--info"}\`, text: r.disagreement })]),
            el("td", { text: \`\${fmt(r.convergence)} / \${fmt(r.tfidf_convergence)}\` }),
            el("td", {}, sigPills),
            el("td", { text: \`\${fmt(r.duration, 0)}s\` }),
          ]);
        })),
      ]);
      main.appendChild(el("section", { class: "panel" }, [
        el("div", { class: "panel-head" }, [
          el("h2", { class: "panel-title", text: \`Individual Run Ledger (\${runs.length} runs)\` }),
          el("span", { class: "panel-note", text: "Click any row to read full R1/R2 claims, disagreement analysis & RLHF audit" }),
        ]),
        el("div", { class: "table-wrap" }, [ledger]),
      ]));
    }

    // ─── Paired Phase 1 (Roles ON) vs Phase 2 (Roles OFF) View ─────────────────
    function renderDiffView(main) {
      const p1Runs = DATA.runs.filter((r) => r.phaseId === "phase01_localMono");
      const p2Runs = DATA.runs.filter((r) => r.phaseId === "phase02_localMono_noRoles");
      const g1 = new Map(aggregateConfigs(p1Runs).map((g) => [g.rawConfig, g]));
      const g2 = new Map(aggregateConfigs(p2Runs).map((g) => [g.rawConfig, g]));
      const q = state.search.trim().toLowerCase();

      const pairs = [];
      for (const [cfg, on] of g1.entries()) {
        const off = g2.get(cfg);
        if (!off) continue;
        if (q && !cfg.toLowerCase().includes(q)) continue;
        pairs.push({ config: cfg, on, off });
      }

      if (!pairs.length) {
        main.appendChild(el("div", { class: "panel empty-state", text: "No overlapping models found between Phase 1 (Roles ON) and Phase 2 (Roles OFF) yet." }));
        return;
      }

      const grid = el("div", { class: "panel-grid" }, [
        el("section", { class: "panel" }, [
          el("div", { class: "panel-head" }, [
            el("h2", { class: "panel-title", text: "R1 Jaccard Shift: Roles ON → Roles OFF" }),
            el("span", { class: "panel-note", text: "● Roles ON · ◆ Roles OFF · positive = more collapsed without roles" }),
          ]),
          buildDiffDumbbell(pairs, "avgJac", "Jaccard Roles ON vs OFF"),
        ]),
        el("section", { class: "panel" }, [
          el("div", { class: "panel-head" }, [
            el("h2", { class: "panel-title", text: "R1 TF-IDF Shift: Roles ON → Roles OFF" }),
            el("span", { class: "panel-note", text: "● Roles ON · ◆ Roles OFF · dashed = 0.40 shared-priors alert" }),
          ]),
          buildDiffDumbbell(pairs, "avgTfidf", "TF-IDF Roles ON vs OFF"),
        ]),
      ]);
      main.appendChild(grid);

      const tbl = el("table", {}, [
        el("thead", {}, [el("tr", {}, [
          "Model", "Jaccard (ON → OFF)", "TF-IDF (ON → OFF)", "γ Conf (ON → OFF)", "γ Self-Δ (ON → OFF)", "Disagreement (ON → OFF)", "auto_warn (ON → OFF)", "Shifts (ON → OFF)",
        ].map((h) => el("th", { text: h })))]),
        el("tbody", {}, pairs.map((p) => {
          const fmtDis = (d) => Object.entries(d).filter(([, v]) => v > 0).map(([k, v]) => \`\${k}:\${v}\`).join(", ");
          return el("tr", {}, [
            el("td", { text: shortConfig(p.config) }),
            el("td", { text: \`\${fmt(p.on.avgJac)} → \${fmt(p.off.avgJac)}\` }),
            el("td", { text: \`\${fmt(p.on.avgTfidf)} → \${fmt(p.off.avgTfidf)}\` }),
            el("td", { text: \`\${fmt(p.on.avgGConf, 2)} → \${fmt(p.off.avgGConf, 2)}\` }),
            el("td", { text: \`\${fmt(p.on.avgGDelta)} → \${fmt(p.off.avgGDelta)}\` }),
            el("td", { text: \`\${fmtDis(p.on.dis)} → \${fmtDis(p.off.dis)}\` }),
            el("td", { text: \`\${p.on.s1 + p.on.s2} → \${p.off.s1 + p.off.s2}\` }),
            el("td", { text: \`\${p.on.shifts} → \${p.off.shifts}\` }),
          ]);
        })),
      ]);
      main.appendChild(el("section", { class: "panel" }, [
        el("div", { class: "panel-head" }, [
          el("h2", { class: "panel-title", text: \`Paired Roles ON vs Roles OFF Table (\${pairs.length} / 6 models ready)\` }),
          el("span", { class: "panel-note", text: "Updates automatically as each Phase 2 model finishes" }),
        ]),
        el("div", { class: "table-wrap" }, [tbl]),
      ]));
    }

    document.getElementById("modelSearch").addEventListener("input", (e) => {
      state.search = e.target.value;
      renderMain();
    });
    document.getElementById("signalFilter").addEventListener("change", (e) => {
      state.signal = e.target.value;
      renderMain();
    });

    renderHeader();
    renderTabs();
    renderMain();
  </script>
</body>
</html>`;
}

export function generateDashboard({
  traceRoot = path.join(REPO_ROOT, "trace"),
  outFile = path.join(REPO_ROOT, "reports", "q200-dashboard.html"),
} = {}) {
  const dataset = collectPhaseData(traceRoot);
  const html = buildHtml(dataset);
  const outDir = path.dirname(outFile);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outFile, html, "utf8");
  return { outFile, runCount: dataset.runs.length, phases: dataset.phases };
}

// Run as CLI if executed directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const argv = process.argv.slice(2);
  const outIdx = argv.indexOf("--out");
  const outFile = outIdx >= 0 && argv[outIdx + 1]
    ? path.resolve(process.cwd(), argv[outIdx + 1])
    : path.join(REPO_ROOT, "reports", "q200-dashboard.html");
  const res = generateDashboard({ outFile });
  console.log(`[ARM] Dashboard generated (${res.runCount} runs across ${res.phases.length} phases) → ${path.relative(process.cwd(), res.outFile)}`);
}
