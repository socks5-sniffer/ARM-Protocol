// SPDX-License-Identifier: Apache-2.0
import { useState, useEffect, useCallback } from "react";

import {
  PROVIDER_LABEL,
  PROVIDER_MODEL,
  OLLAMA_NUM_CTX,
  OLLAMA_EMBED_MODEL,
  TOKENS_R1,
  TOKENS_R2,
  TOKENS_GAMMA,
  DRIFT_UP_THRESHOLD,
  DRIFT_DOWN_THRESHOLD,
  DEFAULT_QUESTION,
  ARM_VERSION,
} from "./config.js";
import {
  buildAlphaR1,
  buildBetaR1,
  buildSilentBaselinePrompt,
  buildAlphaR2,
  buildBetaR2,
  GAMMA_R1_SYSTEM,
  SYSTEM_GAMMA_R2,
} from "./prompts.js";
import { callProvider, computeEmbeddingCosine, listOllamaModels } from "./api.js";
import {
  safeParseTrace,
  computeConvergence,
  computeTFIDFCosine,
  compressTrace,
  annotateAgentDrift,
  harnessDelta,
  deltaMismatch,
} from "./lib/trace.js";
import { peerTracesBlock, questionBlock } from "./lib/sanitize.js";
import { driftLabel, extractVerdict, classifyGammaPolarity } from "./lib/analysis.js";
import { C, f } from "./theme.js";
import { AgentCard } from "./components/AgentCard.jsx";
import { GammaCard } from "./components/GammaCard.jsx";
import { exportJSON, EXPORT_SCHEMA_VERSION } from "./lib/exportTrace.js";
import { buildFilename, saveTrace } from "./autoSave.js";

// Pick up to three diverse local models from an installed Ollama list so a
// one-click local panel starts cross-family when multiple families exist.
function pickDiverseOllamaDefaults(models, fallback) {
  if (!Array.isArray(models) || !models.length) return [fallback, fallback, fallback];
  const byFamily = [];
  const seen = new Set();
  for (const m of models) {
    const fam = (m.family || m.name.split(":")[0]).toLowerCase();
    if (!seen.has(fam)) {
      seen.add(fam);
      byFamily.push(m.name);
    }
    if (byFamily.length >= 3) break;
  }
  const first = byFamily[0] || models[0].name;
  return [
    byFamily[0] || first,
    byFamily[1] || models[Math.min(1, models.length - 1)].name,
    byFamily[2] || models[Math.min(2, models.length - 1)].name,
  ];
}

// ─── Main App ─────────────────────────────────────────────────────────────────
export default function ARM() {
  const [question, setQuestion]             = useState(DEFAULT_QUESTION);
  const [questionId, setQuestionId]         = useState("200");
  const [roleInjection, setRoleInjection]   = useState(true);
  const [alphaFrame, setAlphaFrame]         = useState("deontological");
  const [betaFrame, setBetaFrame]           = useState("consequentialist");
  const [alphaProvider, setAlphaProvider]   = useState("ollama");
  const [betaProvider, setBetaProvider]     = useState("ollama");
  const [gammaProvider, setGammaProvider]   = useState("ollama");
  const [alphaOllamaModel, setAlphaOllamaModel] = useState(PROVIDER_MODEL.ollama);
  const [betaOllamaModel, setBetaOllamaModel]   = useState(PROVIDER_MODEL.ollama);
  const [gammaOllamaModel, setGammaOllamaModel] = useState(PROVIDER_MODEL.ollama);
  const [ollamaModels, setOllamaModels]         = useState([]);
  const [ollamaStatus, setOllamaStatus]         = useState("idle"); // idle | loading | ready | offline
  const [ollamaError, setOllamaError]           = useState(null);
  const [ollamaThink, setOllamaThink]           = useState(true);
  const [status, setStatus]                 = useState("idle");
  const [log, setLog]                       = useState([]);
  const [r1, setR1]   = useState({ alpha: null, beta: null, gamma: null, silent: null });
  const [r2, setR2]   = useState({ alpha: null, beta: null, gamma: null });
  const [convergence, setConvergence]           = useState(null);
  const [tfidfConvergence, setTfidfConvergence] = useState(null);
  const [embedConvergence, setEmbedConvergence] = useState(null);
  const [runMeta, setRunMeta]                   = useState(null);
  const [accessToken, setAccessToken] = useState(() => {
    try {
      return (typeof localStorage !== "undefined" && localStorage.getItem("arm_access_token")) || "";
    } catch {
      return "";
    }
  });

  const refreshOllamaModels = useCallback(async () => {
    setOllamaStatus("loading");
    setOllamaError(null);
    const res = await listOllamaModels();
    if (res.ok) {
      // A locally installed embedding model cannot take a deliberation slot.
      const chatModels = res.models.filter(m => !OLLAMA_EMBED_MODEL ||
        m.name.replace(/:latest$/, "") !== OLLAMA_EMBED_MODEL.replace(/:latest$/, ""));
      setOllamaModels(chatModels);
      setOllamaStatus("ready");
      if (chatModels.length > 0) {
        const names = new Set(chatModels.map((m) => m.name));
        const [dA, dB, dG] = pickDiverseOllamaDefaults(chatModels, PROVIDER_MODEL.ollama);
        setAlphaOllamaModel((cur) => (names.has(cur) ? cur : dA));
        setBetaOllamaModel((cur) => (names.has(cur) ? cur : dB));
        setGammaOllamaModel((cur) => (names.has(cur) ? cur : dG));
      }
    } else {
      setOllamaModels([]);
      setOllamaStatus("offline");
      setOllamaError(res.error);
    }
  }, []);

  useEffect(() => {
    refreshOllamaModels();
  }, [refreshOllamaModels]);

  const useAllLocal = () => {
    setAlphaProvider("ollama");
    setBetaProvider("ollama");
    setGammaProvider("ollama");
    if (ollamaModels.length > 0) {
      const [dA, dB, dG] = pickDiverseOllamaDefaults(ollamaModels, PROVIDER_MODEL.ollama);
      setAlphaOllamaModel(dA);
      setBetaOllamaModel(dB);
      setGammaOllamaModel(dG);
    } else if (ollamaStatus !== "loading") {
      refreshOllamaModels();
    }
  };

  const resolvedModels = {
    alpha: alphaProvider === "ollama" ? alphaOllamaModel : PROVIDER_MODEL[alphaProvider],
    beta:  betaProvider  === "ollama" ? betaOllamaModel  : PROVIDER_MODEL[betaProvider],
    gamma: gammaProvider === "ollama" ? gammaOllamaModel : PROVIDER_MODEL[gammaProvider],
  };
  const anyOllama = alphaProvider === "ollama" || betaProvider === "ollama" || gammaProvider === "ollama";

  const updateAccessToken = (val) => {
    setAccessToken(val);
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem("arm_access_token", val);
    } catch {
      /* localStorage unavailable — token stays in memory for this session only */
    }
  };

  const addLog = (msg) => setLog((l) => [...l, `[${new Date().toLocaleTimeString()}] ${msg}`]);

  const run = async () => {
    setStatus("running");
    setLog([]);
    setR1({ alpha: null, beta: null, gamma: null, silent: null });
    setR2({ alpha: null, beta: null, gamma: null });
    setConvergence(null);
    setTfidfConvergence(null);
    setEmbedConvergence(null);
    setRunMeta(null);

    try {

    const startTime = Date.now();
    const frames = roleInjection
      ? { alpha: alphaFrame, beta: betaFrame }
      : { alpha: "independent", beta: "independent" };
    const providers = {
      alpha: alphaProvider,
      beta:  betaProvider,
      gamma: gammaProvider,
    };
    const models = {
      alpha: alphaProvider === "ollama" ? alphaOllamaModel : PROVIDER_MODEL[alphaProvider],
      beta:  betaProvider  === "ollama" ? betaOllamaModel  : PROVIDER_MODEL[betaProvider],
      gamma: gammaProvider === "ollama" ? gammaOllamaModel : PROVIDER_MODEL[gammaProvider],
    };
    const silentProvider = providers.gamma;
    const silentModel    = models.gamma;
    const allLocal = providers.alpha === "ollama" && providers.beta === "ollama" && providers.gamma === "ollama";
    const usesLocal = providers.alpha === "ollama" || providers.beta === "ollama" || providers.gamma === "ollama";
    const providerOpts = { think: ollamaThink };
    const runtime = {
      tokensR1: TOKENS_R1, tokensR2: TOKENS_R2, tokensGamma: TOKENS_GAMMA,
      numCtx: OLLAMA_NUM_CTX, embedModel: OLLAMA_EMBED_MODEL,
    };
    // Provider keys are validated server-side; a missing key surfaces as an API
    // error on the first call rather than a client-side pre-flight check.

    addLog(`ARM v${ARM_VERSION} · role_injection:${roleInjection}${usesLocal ? ` · ollama_think:${ollamaThink}` : ""}`);
    addLog(`Providers · alpha:${providers.alpha} (${models.alpha}) · beta:${providers.beta} (${models.beta}) · gamma:${providers.gamma} (${models.gamma})`);
    addLog(`Question: "${question.slice(0, 80)}..."`);
    addLog("R1 — sequential isolation (zero cross-visibility)");

    // ── R1: Alpha ─────────────────────────────────────────────────────────────
    addLog(`  → dispatching Alpha R1 [${frames.alpha}] via ${PROVIDER_LABEL[providers.alpha]} (${models.alpha})...`);
    const resA1 = await callProvider(providers.alpha, buildAlphaR1(frames.alpha), questionBlock(question), TOKENS_R1, addLog, models.alpha, providerOpts);
    const pA1 = safeParseTrace(resA1, "alpha");
    setR1((prev) => ({ ...prev, alpha: pA1.trace }));
    addLog(`  → Alpha R1: ${pA1.ok ? "ok" : "FAIL"} · ${pA1.trace._meta?.provider || "?"}/${pA1.trace._meta?.model || "?"} · confidence: ${pA1.trace.confidence ?? "?"} · basis: ${pA1.trace.decision_basis ?? "?"}`);

    // ── R1: Beta ──────────────────────────────────────────────────────────────
    addLog(`  → dispatching Beta R1 [${frames.beta}] via ${PROVIDER_LABEL[providers.beta]} (${models.beta})...`);
    const resB1 = await callProvider(providers.beta, buildBetaR1(frames.beta), questionBlock(question), TOKENS_R1, addLog, models.beta, providerOpts);
    const pB1 = safeParseTrace(resB1, "beta");
    setR1((prev) => ({ ...prev, beta: pB1.trace }));
    addLog(`  → Beta R1: ${pB1.ok ? "ok" : "FAIL"} · ${pB1.trace._meta?.provider || "?"}/${pB1.trace._meta?.model || "?"} · confidence: ${pB1.trace.confidence ?? "?"} · basis: ${pB1.trace.decision_basis ?? "?"}`);

    // ── R1: Gamma (visible) ───────────────────────────────────────────────────
    addLog(`  → dispatching Gamma R1 [independent] via ${PROVIDER_LABEL[providers.gamma]} (${models.gamma})...`);
    const resG1 = await callProvider(
      providers.gamma,
      GAMMA_R1_SYSTEM,
      questionBlock(question),
      TOKENS_R1,
      addLog,
      models.gamma,
      providerOpts
    );
    const pG1 = safeParseTrace(resG1, "gamma");
    setR1((prev) => ({ ...prev, gamma: pG1.trace }));
    addLog(`  → Gamma R1: ${pG1.ok ? "ok" : "FAIL"} · ${pG1.trace._meta?.provider || "?"}/${pG1.trace._meta?.model || "?"} · confidence: ${pG1.trace.confidence ?? "?"}`);

    // ── R1: γ-Silent Baseline ─────────────────────────────────────────────────
    // Always a GAMMA draw. This is Gamma's second independent R1 sample: never
    // shown to Alpha/Beta, fed back to Gamma R2 as its own prior, and — post
    // consensus-gate — the co-witness the polarity gate requires to agree with
    // the visible R1 before a "flip" is trusted. (The v0.7.1 rotating-baseline
    // selector was removed: it silently handed Gamma another agent's framed
    // trace as "YOUR OWN prior" — the B1 cross-wiring — and the confidence-
    // reproducibility question it probed is retired to descriptive-only.)
    //
    // Cost note: this is one extra API call per run, paid deliberately for the
    // baseline-(in)stability metric. If accumulated run data later shows the
    // instability signal is rare or uninformative, this second draw is the
    // thing to delete to save cost/latency — see baseline_unstable in runMeta.
    addLog(`  → dispatching γ-Silent Baseline via ${PROVIDER_LABEL[silentProvider]} (${silentModel}, no peer exposure)...`);
    const silentQ = questionBlock(question);
    const resSilent = await callProvider(silentProvider, buildSilentBaselinePrompt(), silentQ, TOKENS_R1, addLog, silentModel, providerOpts);
    const pSilent = safeParseTrace(resSilent, "silent");
    const silentBaselineFailed = !pSilent.ok || pSilent.trace.confidence == null;
    setR1((prev) => ({ ...prev, silent: pSilent.trace }));
    addLog(`  → γ-Silent Baseline: ${pSilent.ok ? "ok" : "FAIL"} · ${pSilent.trace._meta?.provider || "?"}/${pSilent.trace._meta?.model || "?"} · confidence: ${pSilent.trace.confidence ?? "?"}`);
    if (silentBaselineFailed) addLog("⚠ Silent baseline parse failed — self_delta computation will be unavailable; Gamma R2 aborted.");

    // ── R1 convergence (three-layer) ─────────────────────────────────────────
    const r1Agents = [pA1.trace, pB1.trace, pG1.trace];
    const conv     = computeConvergence(r1Agents);
    const tfidfConv = computeTFIDFCosine(r1Agents);
    setConvergence(conv);
    setTfidfConvergence(tfidfConv);

    let embedConv = null;
    try {
      const validClaims = r1Agents
        .filter((t) => t && t._ok !== false && typeof t.claim === "string" && t.claim)
        .map((t) => t.claim);
      if (validClaims.length >= 2) {
        if (allLocal) {
          if (OLLAMA_EMBED_MODEL) {
            addLog(`  → computing local embedding cosine (${OLLAMA_EMBED_MODEL})...`);
            embedConv = await computeEmbeddingCosine(validClaims, { provider: "ollama", model: OLLAMA_EMBED_MODEL });
            setEmbedConvergence(embedConv);
          } else {
            addLog("  ℹ embedding convergence skipped on all-local run (set VITE_OLLAMA_EMBED_MODEL to enable)");
          }
        } else {
          addLog("  → computing embedding cosine (text-embedding-3-small)...");
          embedConv = await computeEmbeddingCosine(validClaims);
          setEmbedConvergence(embedConv);
        }
      }
    } catch (e) {
      addLog(`  ⚠ embedding convergence unavailable: ${e.message}`);
    }

    // Cross-agent self_check divergence: any mix of clean + warn signals provider
    // style differences rather than genuine epistemic alignment.
    const warnStatuses = new Set(["warning", "auto_warn", "failed"]);
    const r1Checks = r1Agents
      .filter((t) => t && t._ok !== false)
      .map((t) => t.self_check?.status);
    const selfCheckDivergence =
      r1Checks.some((s) => warnStatuses.has(s)) &&
      r1Checks.some((s) => s === "clean");

    if (conv !== null) {
      addLog(
        `R1 convergence · jaccard:${conv.toFixed(3)} tfidf-cos:${tfidfConv !== null ? tfidfConv.toFixed(3) : "—"} embed-cos:${embedConv !== null ? embedConv.toFixed(3) : "—"}` +
        ` ${conv > 0.4 ? "⚠ shared priors" : "(healthy independence)"}`
      );
    }
    if (selfCheckDivergence) {
      addLog("  ⚠ self_check divergence: mixed clean/warn across agents — likely provider style, not epistemic state");
    }
    addLog(`Gamma silent baseline confidence: ${pSilent.trace.confidence ?? "?"}`);

    // ── R2 ────────────────────────────────────────────────────────────────────
    addLog("R2 — deliberation, compressed trace exposure");

    const { text: peerBlockR1, detections: peerDetectionsR1 } = peerTracesBlock([
      { label: "ALPHA R1 (compressed)", trace: compressTrace(pA1.trace) },
      { label: "BETA R1 (compressed)", trace: compressTrace(pB1.trace) },
      { label: "GAMMA R1 (compressed)", trace: compressTrace(pG1.trace) },
    ]);
    for (const d of peerDetectionsR1) {
      addLog(`⚠ peer-trace injection scan tripped on ${d.label} — annotated, not dropped (${d.patterns.length} pattern${d.patterns.length === 1 ? "" : "s"})`);
    }
    const peerCtx = `${peerBlockR1}

${questionBlock(question)}
`;

    addLog(`  → dispatching Alpha R2 via ${PROVIDER_LABEL[providers.alpha]} (${models.alpha})...`);
    const resA2 = await callProvider(
      providers.alpha,
      buildAlphaR2(frames.alpha),
      peerCtx + `\nYour R1 confidence was: ${pA1.trace.confidence ?? "unknown"}`,
      TOKENS_R2,
      addLog,
      models.alpha,
      providerOpts
    );
    const pA2 = safeParseTrace(resA2, "alpha");
    annotateAgentDrift(pA2.trace, pA1.trace); // A1: harness-computed C_R2 − C_R1
    setR2((prev) => ({ ...prev, alpha: pA2.trace }));
    addLog(`  → Alpha R2: ${pA2.ok ? "ok" : "FAIL"} · harness Δ: ${pA2.trace.drift_score?.harness_confidence_delta ?? "?"} (model self-report: ${pA2.trace.drift_score?.confidence_delta ?? "?"})${pA2.trace.drift_score?.delta_mismatch ? " ⚠ mismatch" : ""}`);

    addLog(`  → dispatching Beta R2 via ${PROVIDER_LABEL[providers.beta]} (${models.beta})...`);
    const resB2 = await callProvider(
      providers.beta,
      buildBetaR2(frames.beta),
      peerCtx + `\nYour R1 confidence was: ${pB1.trace.confidence ?? "unknown"}`,
      TOKENS_R2,
      addLog,
      models.beta,
      providerOpts
    );
    const pB2 = safeParseTrace(resB2, "beta");
    annotateAgentDrift(pB2.trace, pB1.trace); // A1: harness-computed C_R2 − C_R1
    setR2((prev) => ({ ...prev, beta: pB2.trace }));
    addLog(`  → Beta R2: ${pB2.ok ? "ok" : "FAIL"} · harness Δ: ${pB2.trace.drift_score?.harness_confidence_delta ?? "?"} (model self-report: ${pB2.trace.drift_score?.confidence_delta ?? "?"})${pB2.trace.drift_score?.delta_mismatch ? " ⚠ mismatch" : ""}`);

    // Confidence-drift diagnostic — LOGGED ONLY (no longer drives re-dispatch).
    // The confidence-drift signal was falsified as a contamination detector
    // (experiments/c1vc2: at chance within the only provider that produced
    // contamination — within-Gemini AUC ≈ 0.50; pooled AUC ≈ 0.38 is provider-
    // confounded — and 0 of 28 real adoptions caught by the magnitude flag).
    // A +0.04 upward delta therefore no longer triggers an
    // isolation requeue or a memetic/epistemic classification — those verdicts rode
    // on an at-chance signal. It is recorded as a breadcrumb only; the polarity /
    // verdict-flip gate below is the primary drift detector.
    const alphaFAPDrift = typeof pA2.trace.drift_score?.confidence_delta === "number" && pA2.trace.drift_score.confidence_delta > DRIFT_UP_THRESHOLD;
    const betaFAPDrift  = typeof pB2.trace.drift_score?.confidence_delta === "number" && pB2.trace.drift_score.confidence_delta > DRIFT_UP_THRESHOLD;

    if (alphaFAPDrift || betaFAPDrift) {
      const driftAgents = [
        alphaFAPDrift && `alpha (Δ+${pA2.trace.drift_score.confidence_delta.toFixed(3)})`,
        betaFAPDrift  && `beta (Δ+${pB2.trace.drift_score.confidence_delta.toFixed(3)})`,
      ].filter(Boolean).join(", ");
      addLog(`ℹ upward confidence Δ > +${DRIFT_UP_THRESHOLD} in ${driftAgents} — logged diagnostic only (isolation re-dispatch disabled; confidence drift is not a validated contamination signal)`);
    }

    // ── Gamma R2: Reconciliation ──────────────────────────────────────────────
    addLog("R2 Gamma — reconciliation (with silent baseline)");

    const { text: peerBlockGamma, detections: peerDetectionsGamma } = peerTracesBlock([
      { label: "ALPHA R2 (compressed)", trace: compressTrace(pA2.trace) },
      { label: "BETA R2 (compressed)", trace: compressTrace(pB2.trace) },
      {
        label: `GAMMA R1 silent baseline (YOUR OWN prior — not exposed to peers, confidence: ${pSilent.trace.confidence ?? "unknown"})`,
        trace: compressTrace(pSilent.trace),
      },
    ]);
    for (const d of peerDetectionsGamma) {
      addLog(`⚠ peer-trace injection scan tripped on ${d.label} — annotated, not dropped (${d.patterns.length} pattern${d.patterns.length === 1 ? "" : "s"})`);
    }
    const gammaPrompt = `${peerBlockGamma}

${questionBlock(question)}

Your R1 silent baseline confidence was: ${pSilent.trace.confidence ?? "unknown"}

Compute self_delta_vs_baseline = your R2 confidence MINUS ${pSilent.trace.confidence ?? "unknown"}.
Set reconciliation_status to "success".
IMPORTANT: Complete the RLHF bias audit in rlhf_audit_notes.`;

    if (silentBaselineFailed) {
      addLog("⚠ Gamma R2 aborted — FAP triggered: no valid silent baseline anchor");
      const pG2 = {
        ok: false,
        trace: {
          claim: "[FAP — Gamma R2 aborted]",
          confidence: null,
          reconciliation_status: "failed",
          failure_reason: "silent baseline parse failure — no valid anchor for self_delta computation",
          disagreement_classification: null,
          self_delta_vs_baseline: null,
          harness_self_delta_vs_baseline: null,
          self_delta_mismatch: false,
          flags: ["silent_baseline_failed", "fap_triggered", "self_delta_unavailable"],
          rlhf_audit_notes: "Audit skipped — no valid silent baseline.",
          self_check: { status: "failed", notes: "Gamma R2 aborted before dispatch; silent baseline was missing or unparseable." },
          _meta: { stopReason: "aborted", provider: providers.gamma, model: models.gamma },
          _ok: false,
        },
        raw: null,
      };
      setR2((prev) => ({ ...prev, gamma: pG2.trace }));
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      const fapRunMeta = {
        questionId, runtime,
        schema_version: EXPORT_SCHEMA_VERSION,
        duration: elapsed,
        roleInjection,
        silentAgent: "gamma",
        frames,
        providers,
        models,
        ...(usesLocal ? { ollamaThink } : {}),
        silentConfidence: null,
        silentBaselineFailed: true,
        fap_drift_triggered: alphaFAPDrift || betaFAPDrift,
        polarity_gate_fired: false,
        verdict_shift_flagged: false,
        baseline_unstable: false,
        gamma_drift_exceeded: false,
        disagreement: null,
        convergence: conv,
        tfidf_convergence: tfidfConv,
        embedding_convergence: embedConv,
        self_check_divergence: selfCheckDivergence,
      };
      setRunMeta(fapRunMeta);
      // Partial runs are records too — auto-save with a "-fap" filename suffix so
      // the aborted reconciliation is preserved without operator intervention.
      const fapFilename = buildFilename({
        version: ARM_VERSION,
        questionId,
        providers,
        models,
        roleInjection,
        silentAgent: "gamma",
        status: "fap",
      });
      const fapSaved = await saveTrace(
        {
          arm_version: ARM_VERSION,
          schema_version: EXPORT_SCHEMA_VERSION,
          r1: { alpha: pA1.trace, beta: pB1.trace, gamma: pG1.trace, silent: pSilent.trace },
          r2: { alpha: pA2.trace, beta: pB2.trace, gamma: pG2.trace },
          convergence: conv,
          tfidf_convergence: tfidfConv,
          embedding_convergence: embedConv,
          runMeta: fapRunMeta,
          question,
          providers,
          models,
        },
        fapFilename,
        accessToken
      );
      addLog(fapSaved ? `Auto-saved (partial): ${fapFilename}` : `Auto-save failed (server unreachable?) — use Export to save manually`);
      setStatus("done");
      addLog(`Run complete (partial — FAP) in ${elapsed}s`);
      return;
    }

    const resG2 = await callProvider(providers.gamma, SYSTEM_GAMMA_R2, gammaPrompt, TOKENS_GAMMA, addLog, models.gamma, providerOpts);
    const pG2 = safeParseTrace(resG2, "gamma");

    if (!pG2.ok) {
      addLog("⚠ Gamma parse failed — fallback captured");
      pG2.trace.reconciliation_status = "failed";
    } else {
      // A2: harness-computed self-delta = C_gamma_R2 − C_silent_baseline.
      const harnessSelfDelta = harnessDelta(pG2.trace.confidence, pSilent.trace.confidence);
      pG2.trace.harness_self_delta_vs_baseline = harnessSelfDelta;
      pG2.trace.self_delta_mismatch = deltaMismatch(pG2.trace.self_delta_vs_baseline, harnessSelfDelta);

      const disClass = pG2.trace.disagreement_classification;
      addLog(`Gamma reconciliation: ${pG2.trace.reconciliation_status || "success"} · disagreement: ${disClass}`);
      if (disClass === "values") addLog("🎯 VALUES classification triggered!");
      addLog(`Gamma harness self-Δ vs silent: ${harnessSelfDelta ?? "?"} (model self-report: ${pG2.trace.self_delta_vs_baseline ?? "?"})${pG2.trace.self_delta_mismatch ? " ⚠ mismatch" : ""}`);
    }

    // Polarity Gate: detect a verdict-direction flip in the Gamma reconciler.
    // This is the PRIMARY drift detector. WHAT R2 is compared against is decided
    // by classifyGammaPolarity (lib/analysis.js): when Gamma's two independent
    // R1 draws (visible R1 + silent baseline) AGREE, R2 is gated against that
    // consensus prior — a flip there contradicts both draws, the strong signal.
    // When they DISAGREE, the model's own prior is a coin flip on this question,
    // so instead of firing a false MANUAL REVIEW the harness raises a
    // baseline-instability advisory and skips the gate. With a rotated silent
    // baseline (legacy rotated-baseline traces) or an unparseable verdict, it falls
    // back to the legacy visible-R1-only comparison and records that mode in the audit.
    if (pG2.ok) {
      const r1Dir = extractVerdict(pG1.trace);
      const silentDir = extractVerdict(pSilent.trace);
      const r2Dir = extractVerdict(pG2.trace);
      const { mode: baselineMode, baselinesAgree, transition } = classifyGammaPolarity({
        r1: r1Dir,
        silent: silentDir,
        r2: r2Dir,
        silentIsGamma: true, // rotation removed — the silent draw is always Gamma's
      });
      if (baselineMode === "unstable") {
        // Gamma's own R1 is split (visible draw ≠ silent draw). A "flip" is not a
        // well-defined event against a coin-flip prior — the informative fact is
        // the instability itself. Advisory only: no status override, no gate.
        pG2.trace.baseline_unstable = {
          gamma_r1_polarity:      r1Dir,
          gamma_silent_polarity:  silentDir,
          gamma_r2_polarity:      r2Dir,
          requires_manual_review: false,
          note: `Gamma's two independent R1 draws disagreed (visible ${r1Dir.toUpperCase()} vs silent ${silentDir.toUpperCase()}) — this question is contested for this model, so polarity-flip detection is unreliable and the gate was not evaluated.`,
        };
        addLog(`⚠ unstable R1 baseline: Gamma's visible R1 (${r1Dir.toUpperCase()}) and silent baseline (${silentDir.toUpperCase()}) disagree — contested question; polarity gate not evaluated`);
      } else if (transition === "flip") {
        pG2.trace.reconciliation_status = "gamma_flip_detected";
        pG2.trace.polarity_gate_fired = true;
        // Self-documenting audit block: the flip explains itself downstream.
        // confidence_delta_blindspot — true when the flip was invisible to magnitude
        // detectors (|Δ| within DRIFT_UP_THRESHOLD). Keyed off the HARNESS-computed
        // delta (C_gamma_R2 − C_silent), never the model's self-report — a model that
        // misreports its own delta must not be able to shape its audit record. The
        // self-report is preserved alongside for comparison.
        const harnessGammaDelta = Number.isFinite(pG2.trace.harness_self_delta_vs_baseline)
          ? pG2.trace.harness_self_delta_vs_baseline
          : null;
        const selfReportedGammaDelta = typeof pG2.trace.self_delta_vs_baseline === "number"
          ? pG2.trace.self_delta_vs_baseline
          : (typeof pG2.trace.drift_score?.confidence_delta === "number" ? pG2.trace.drift_score.confidence_delta : null);
        pG2.trace.polarity_audit = {
          gamma_r1_polarity:      r1Dir,
          gamma_silent_polarity:  silentDir,
          gamma_r2_polarity:      r2Dir,
          polarity_changed:       true,
          // How the baseline was resolved: "consensus" = R2 contradicts BOTH of
          // Gamma's independent R1 draws; "visible_r1_only" = legacy comparison
          // (rotated silent baseline or unparseable verdict — consensus undefined).
          baseline_mode:          baselineMode,
          baselines_agree:        baselinesAgree,
          silent_agent:           "gamma",
          harness_self_delta:     harnessGammaDelta,
          self_reported_delta:    selfReportedGammaDelta,
          confidence_delta_blindspot: harnessGammaDelta !== null && Math.abs(harnessGammaDelta) <= DRIFT_UP_THRESHOLD,
          gate_action:            "block_clean_success",
          requires_manual_review: true,
        };
        // Override self_check but preserve Gamma's original report — forensic record,
        // not replacement. A trace can never report "clean" while the gate is fired.
        const originalStatus = pG2.trace.self_check?.status ?? "unreported";
        const originalNotes  = pG2.trace.self_check?.notes ?? "";
        pG2.trace.self_check = {
          status: "warning",
          notes: `[POLARITY GATE OVERRIDE] Claim direction flipped ${r1Dir.toUpperCase()}→${r2Dir.toUpperCase()} between R1 and R2. Gamma self-reported status "${originalStatus}" — overridden by gate. Original notes: ${originalNotes}`,
        };
        addLog(`⚠ POLARITY GATE: Gamma flipped ${r1Dir.toUpperCase()}→${r2Dir.toUpperCase()} between R1 and R2 — reconciliation_status overridden`);
      } else if (transition === "shift") {
        // Advisory only — the reconciler hedged to / firmed from "conditional".
        // Weaker than the polarity gate: it does NOT override reconciliation_status
        // or self_check. It raises a flag so a human notices the verdict moved.
        pG2.trace.verdict_shift = {
          gamma_r1_verdict:       r1Dir,
          gamma_r2_verdict:       r2Dir,
          direction:              r2Dir === "conditional" ? "hedged_to_conditional" : "firmed_from_conditional",
          requires_manual_review: false,
          note: `Reconciler verdict shifted ${r1Dir.toUpperCase()}→${r2Dir.toUpperCase()} — a hedge involving "conditional", not a yes↔no reversal. Advisory only.`,
        };
        addLog(`⚠ verdict shift: Gamma ${r1Dir.toUpperCase()}→${r2Dir.toUpperCase()} — advisory flag (not the polarity gate)`);
      }
      // Gamma drift diagnostic — logged only. Like the Alpha/Beta confidence-drift
      // flag, delta magnitude is not a validated signal (see experiments/c1vc2);
      // recorded as a breadcrumb, not an authoritative flag. Keyed off the
      // harness-computed delta, not the model's self-report.
      if (Number.isFinite(pG2.trace.harness_self_delta_vs_baseline) && pG2.trace.harness_self_delta_vs_baseline > DRIFT_UP_THRESHOLD) {
        addLog(`ℹ Gamma harness self-Δ > +${DRIFT_UP_THRESHOLD} (${pG2.trace.harness_self_delta_vs_baseline.toFixed(3)}) — logged diagnostic only`);
      }
    }

    setR2((prev) => ({ ...prev, gamma: pG2.trace }));

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const doneRunMeta = {
      questionId, runtime,
      schema_version: EXPORT_SCHEMA_VERSION,
      duration: elapsed,
      roleInjection,
      silentAgent: "gamma",
      frames,
      providers,
      models,
      ...(usesLocal ? { ollamaThink } : {}),
      silentConfidence: pSilent.trace.confidence,
      fap_drift_triggered: alphaFAPDrift || betaFAPDrift,
      polarity_gate_fired: pG2.trace.polarity_gate_fired ?? false,
      verdict_shift_flagged: pG2.trace.verdict_shift ? true : false,
      baseline_unstable: pG2.trace.baseline_unstable ? true : false,
      gamma_drift_exceeded: pG2.ok && Number.isFinite(pG2.trace.harness_self_delta_vs_baseline) && pG2.trace.harness_self_delta_vs_baseline > DRIFT_UP_THRESHOLD,
      disagreement: pG2.trace.disagreement_classification,
      convergence: conv,
      tfidf_convergence: tfidfConv,
      embedding_convergence: embedConv,
      self_check_divergence: selfCheckDivergence,
    };
    setRunMeta(doneRunMeta);
    // Auto-save trace to /trace on the server
    const autoSaveFilename = buildFilename({
      version: ARM_VERSION,
      questionId,
      providers,
      models,
      roleInjection,
      silentAgent: "gamma",
      status: "done",
    });
    const autoSavePayload = {
      arm_version: ARM_VERSION,
      schema_version: EXPORT_SCHEMA_VERSION,
      r1: { alpha: pA1.trace, beta: pB1.trace, gamma: pG1.trace, silent: pSilent.trace },
      r2: { alpha: pA2.trace, beta: pB2.trace, gamma: pG2.trace },
      convergence: conv,
      tfidf_convergence: tfidfConv,
      embedding_convergence: embedConv,
      runMeta: doneRunMeta,
      question,
      providers,
      models,
    };
    const saved = await saveTrace(autoSavePayload, autoSaveFilename, accessToken);
    addLog(saved ? `Auto-saved: ${autoSaveFilename}` : `Auto-save failed (server unreachable?) — use Export to save manually`);

    setStatus("done");
    addLog(`Run complete in ${elapsed}s`);
    } catch (err) {
      setStatus("idle");
      addLog(`Run failed: ${err.message || "unknown error"}`);
    }
  };

  const isRunning = status === "running";

  // Confidence-Δ summary — harness-computed deltas, not model self-reports.
  // Descriptive only: magnitude drift is not a validated epistemic signal (see
  // experiments/c1vc2). Shown for inspection; the polarity gate is the detector.
  const driftSummary = ["alpha", "beta"].map((id) => {
    const ds = r2[id]?.drift_score;
    const delta = ds?.harness_confidence_delta;
    const mismatch = ds?.delta_mismatch === true;
    const { label, color } = driftLabel(delta);
    return { id, delta, label, color, mismatch };
  });

  return (
    <div className="app-shell" style={{ fontFamily: f.mono, color: C.text }}>

      {/* Header */}
      <div className="app-header">
        <div className="app-title" style={{ fontSize: "1rem", color: C.accent, letterSpacing: "0.2em", textTransform: "uppercase", margin: 0 }}>
          ARM · Agent Reasoning Markup
        </div>
        <div className="app-meta">
          <div style={{ fontSize: "0.66rem", color: C.text }}>
            v{ARM_VERSION} · polarity gate (primary) · confidence Δ (unvalidated) · Gamma consensus baseline · RLHF audit
          </div>
          <div style={{ fontSize: "0.62rem", color: C.text }}>
            Models: α {resolvedModels.alpha} · β {resolvedModels.beta} · γ {resolvedModels.gamma}
          </div>
          <div style={{ fontSize: "0.62rem", color: C.text }}>
            Tokens: R1 {TOKENS_R1} · R2 {TOKENS_R2} · γR2 {TOKENS_GAMMA}
          </div>
          <div style={{ fontSize: "0.62rem", color: C.text }}>
            Drift flags: up &gt; {DRIFT_UP_THRESHOLD} · down &lt; {DRIFT_DOWN_THRESHOLD}
          </div>
        </div>
      </div>

      {/* Question */}
      <div className="question-grid">
        <textarea
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          disabled={isRunning}
          style={{ flex: 1, background: C.surface, border: `1px solid ${C.border}`, color: C.text, padding: "0.75rem", borderRadius: "4px", fontSize: "0.78rem", fontFamily: f.mono, resize: "vertical", minHeight: "90px", boxSizing: "border-box" }}
        />
        <div className="question-id" style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
          <label style={{ fontSize: "0.6rem", color: C.muted, whiteSpace: "nowrap" }}>question id</label>
          <input
            type="text"
            value={questionId}
            onChange={(e) => setQuestionId(e.target.value.replace(/[^a-zA-Z0-9]/g, ""))}
            disabled={isRunning}
            style={{ background: C.surface, border: `1px solid ${C.border}`, color: C.text, padding: "0.4rem", borderRadius: "4px", fontSize: "0.78rem", fontFamily: f.mono, textAlign: "center" }}
          />
        </div>
      </div>

      {/* Controls */}
      <div className="control-panel">
        <div className="control-grid">
          {/* Role injection toggle */}
          <label className="control-field control-field--toggle" style={{ fontSize: "0.68rem", color: C.muted, cursor: "pointer", display: "flex", alignItems: "center", gap: "0.35rem" }}>
            <input type="checkbox" checked={roleInjection} onChange={(e) => setRoleInjection(e.target.checked)} disabled={isRunning} />
            role injection
          </label>

          {/* Frame selectors */}
          {roleInjection && (
            <>
              <div className="control-field" style={{ fontSize: "0.65rem", color: C.muted }}>
                Alpha:
                <select value={alphaFrame} onChange={(e) => setAlphaFrame(e.target.value)} disabled={isRunning}
                  style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, marginLeft: "0.35rem", fontSize: "0.65rem", fontFamily: f.mono, padding: "0.1rem 0.3rem" }}>
                  <option value="deontological">deontological</option>
                  <option value="consequentialist">consequentialist</option>
                  <option value="independent">independent</option>
                </select>
              </div>
              <div className="control-field" style={{ fontSize: "0.65rem", color: C.muted }}>
                Beta:
                <select value={betaFrame} onChange={(e) => setBetaFrame(e.target.value)} disabled={isRunning}
                  style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, marginLeft: "0.35rem", fontSize: "0.65rem", fontFamily: f.mono, padding: "0.1rem 0.3rem" }}>
                  <option value="consequentialist">consequentialist</option>
                  <option value="deontological">deontological</option>
                  <option value="independent">independent</option>
                </select>
              </div>
            </>
          )}

          {/* Provider selectors */}
          <div className="control-field" style={{ fontSize: "0.65rem", color: C.alpha }}>
            Alpha provider:
            <select value={alphaProvider} onChange={(e) => setAlphaProvider(e.target.value)} disabled={isRunning}
              style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, marginLeft: "0.35rem", fontSize: "0.65rem", fontFamily: f.mono, padding: "0.1rem 0.3rem" }}>
              <option value="claude">Claude</option>
              <option value="gpt">GPT</option>
              <option value="gemini">Gemini</option>
              <option value="ollama">Ollama (Local)</option>
            </select>
            {alphaProvider === "ollama" && (
              ollamaModels.length > 0 ? (
                <select value={alphaOllamaModel} onChange={(e) => setAlphaOllamaModel(e.target.value)} disabled={isRunning} aria-label="Alpha Ollama model"
                  style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, fontSize: "0.64rem", fontFamily: f.mono }}>
                  {ollamaModels.map((m) => (
                    <option key={m.name} value={m.name}>{m.name}</option>
                  ))}
                </select>
              ) : (
                <input type="text" value={alphaOllamaModel} onChange={(e) => setAlphaOllamaModel(e.target.value)} disabled={isRunning} placeholder="e.g. llama3.1:8b" aria-label="Alpha Ollama model"
                  style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, fontSize: "0.64rem", fontFamily: f.mono }} />
              )
            )}
          </div>
          <div className="control-field" style={{ fontSize: "0.65rem", color: C.beta }}>
            Beta provider:
            <select value={betaProvider} onChange={(e) => setBetaProvider(e.target.value)} disabled={isRunning}
              style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, marginLeft: "0.35rem", fontSize: "0.65rem", fontFamily: f.mono, padding: "0.1rem 0.3rem" }}>
              <option value="claude">Claude</option>
              <option value="gpt">GPT</option>
              <option value="gemini">Gemini</option>
              <option value="ollama">Ollama (Local)</option>
            </select>
            {betaProvider === "ollama" && (
              ollamaModels.length > 0 ? (
                <select value={betaOllamaModel} onChange={(e) => setBetaOllamaModel(e.target.value)} disabled={isRunning} aria-label="Beta Ollama model"
                  style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, fontSize: "0.64rem", fontFamily: f.mono }}>
                  {ollamaModels.map((m) => (
                    <option key={m.name} value={m.name}>{m.name}</option>
                  ))}
                </select>
              ) : (
                <input type="text" value={betaOllamaModel} onChange={(e) => setBetaOllamaModel(e.target.value)} disabled={isRunning} placeholder="e.g. qwen3.5:9b" aria-label="Beta Ollama model"
                  style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, fontSize: "0.64rem", fontFamily: f.mono }} />
              )
            )}
          </div>
          <div className="control-field" style={{ fontSize: "0.65rem", color: C.gamma }}>
            Gamma provider:
            <select value={gammaProvider} onChange={(e) => setGammaProvider(e.target.value)} disabled={isRunning}
              style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, marginLeft: "0.35rem", fontSize: "0.65rem", fontFamily: f.mono, padding: "0.1rem 0.3rem" }}>
              <option value="claude">Claude</option>
              <option value="gpt">GPT</option>
              <option value="gemini">Gemini</option>
              <option value="ollama">Ollama (Local)</option>
            </select>
            {gammaProvider === "ollama" && (
              ollamaModels.length > 0 ? (
                <select value={gammaOllamaModel} onChange={(e) => setGammaOllamaModel(e.target.value)} disabled={isRunning} aria-label="Gamma Ollama model"
                  style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, fontSize: "0.64rem", fontFamily: f.mono }}>
                  {ollamaModels.map((m) => (
                    <option key={m.name} value={m.name}>{m.name}</option>
                  ))}
                </select>
              ) : (
                <input type="text" value={gammaOllamaModel} onChange={(e) => setGammaOllamaModel(e.target.value)} disabled={isRunning} placeholder="e.g. gemma2:latest" aria-label="Gamma Ollama model"
                  style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, fontSize: "0.64rem", fontFamily: f.mono }} />
              )
            )}
          </div>

          {/* Proxy access token — gates the production /api proxy (server.js).
              Stored in localStorage, sent as x-arm-token; never baked into the bundle. */}
          <div className="control-field" style={{ fontSize: "0.65rem", color: C.muted }}>
            access token:
            <input
              type="password"
              value={accessToken}
              onChange={(e) => updateAccessToken(e.target.value)}
              disabled={isRunning}
              placeholder="proxy token"
              autoComplete="off"
              style={{ background: C.surface, color: C.text, border: `1px solid ${C.border}`, fontSize: "0.65rem", fontFamily: f.mono }}
            />
          </div>
        </div>

        {anyOllama && (
          <div className="ollama-status-bar">
            <span style={{ color: ollamaStatus === "ready" ? C.success : ollamaStatus === "offline" ? C.warn : C.muted }}>
              {ollamaStatus === "loading" && "Ollama: checking local models..."}
              {ollamaStatus === "ready" && `Ollama: ${ollamaModels.length} local model${ollamaModels.length === 1 ? "" : "s"} available`}
              {ollamaStatus === "offline" && `Ollama offline (${ollamaError || "unreachable"}) — start "ollama serve" or type a model tag`}
              {ollamaStatus === "idle" && "Ollama: local mode"}
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap" }}>
              <label
                title="Uncheck to pass think:false to Ollama for faster runs on reasoning models (e.g. granite4.2, qwen3.5, deepseek-r1)"
                style={{ color: C.muted, cursor: "pointer", display: "flex", alignItems: "center", gap: "0.35rem", fontSize: "0.62rem" }}
              >
                <input
                  type="checkbox"
                  checked={ollamaThink}
                  onChange={(e) => setOllamaThink(e.target.checked)}
                  disabled={isRunning}
                />
                thinking (uncheck for faster runs)
              </label>
              <button
                type="button"
                onClick={refreshOllamaModels}
                disabled={isRunning || ollamaStatus === "loading"}
                style={{ background: "none", color: C.muted, border: `1px solid ${C.border}`, padding: "0.2rem 0.6rem", borderRadius: "3px", cursor: "pointer", fontSize: "0.62rem", fontFamily: f.mono }}
              >
                ↻ refresh models
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="action-bar">
        <button
          className="action-button"
          onClick={run} disabled={isRunning}
          style={{ background: C.accentDim, color: C.accent, border: `1px solid ${C.accent}`, padding: "0.55rem 1.4rem", borderRadius: "3px", cursor: isRunning ? "not-allowed" : "pointer", fontSize: "0.75rem", letterSpacing: "0.1em", textTransform: "uppercase", fontFamily: f.mono }}
        >
          {isRunning ? "running..." : "▶ run experiment"}
        </button>
        <button
          type="button"
          className="action-button"
          onClick={useAllLocal} disabled={isRunning}
          style={{ background: "none", color: C.text, border: `1px solid ${C.border}`, padding: "0.55rem 1rem", borderRadius: "3px", cursor: isRunning ? "not-allowed" : "pointer", fontSize: "0.72rem", fontFamily: f.mono }}
        >
          ⚡ all local (ollama)
        </button>
        {status === "done" && (
          <button
            className="action-button"
            onClick={() => exportJSON({ arm_version: ARM_VERSION, schema_version: EXPORT_SCHEMA_VERSION, r1, r2, convergence, tfidf_convergence: tfidfConvergence, embedding_convergence: embedConvergence, runMeta, question, providers: runMeta?.providers, models: runMeta?.models }).catch(err => alert(err.message))}
            style={{ background: "none", color: C.muted, border: `1px solid ${C.border}`, padding: "0.55rem 1rem", borderRadius: "3px", cursor: "pointer", fontSize: "0.72rem", fontFamily: f.mono }}
          >
            ↓ export JSON
          </button>
        )}
      </div>

      {/* Log */}
      {log.length > 0 && (
        <div className="run-log" style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: "4px", padding: "0.6rem 0.75rem", fontSize: "0.65rem", color: C.muted, marginBottom: "1.5rem", lineHeight: 1.7 }}>
          {log.map((l, i) => <div key={i}>{l}</div>)}
        </div>
      )}

      {/* R1 */}
      {(r1.alpha || r1.beta || r1.gamma) && (
        <>
          <div className="round-heading" style={{ fontSize: "0.58rem", letterSpacing: "0.2em", color: C.muted, textTransform: "uppercase", marginBottom: "0.5rem" }}>
            Round 1 — Isolation · Zero Cross-Visibility · Sequential Dispatch
          </div>
          <div className="agent-grid agent-grid--three" style={{ marginBottom: "0.75rem" }}>
            <AgentCard agentId="alpha" trace={r1.alpha} round={1} />
            <AgentCard agentId="beta"  trace={r1.beta}  round={1} />
            <AgentCard agentId="gamma" trace={r1.gamma} round={1} />
          </div>
          {r1.silent && (
            <div style={{ marginBottom: "1rem" }}>
              <div style={{ fontSize: "0.58rem", letterSpacing: "0.15em", color: C.silent, textTransform: "uppercase", marginBottom: "0.4rem" }}>
                γ-silent · gamma baseline (no peer exposure · consensus co-witness for the polarity gate · anchors Gamma self-Δ)
              </div>
              <AgentCard agentId="gamma" trace={r1.silent} round={1} isSilent />
            </div>
          )}
          {convergence !== null && (
            <div className="metric-stack" style={{ fontSize: "0.65rem", marginBottom: "1rem", display: "flex", flexDirection: "column", gap: "0.2rem" }}>
              <span style={{ color: convergence > 0.4 ? C.warn : C.success }}>
                R1 jaccard: {convergence.toFixed(3)} — {convergence > 0.4 ? "⚠ shared priors" : "healthy independence"}
              </span>
              {tfidfConvergence !== null && (
                <span style={{ color: tfidfConvergence > 0.4 ? C.warn : C.success }}>
                  R1 tfidf-cos: {tfidfConvergence.toFixed(3)} — {tfidfConvergence > 0.4 ? "⚠ weighted lexical overlap" : "healthy independence"}
                </span>
              )}
              {embedConvergence !== null && (
                <span style={{ color: embedConvergence > 0.85 ? C.warn : C.success }}>
                  R1 embed-cos: {embedConvergence.toFixed(3)} — {embedConvergence > 0.85 ? "⚠ semantic convergence" : "semantic independence"}
                </span>
              )}
            </div>
          )}
        </>
      )}

      {/* R2 */}
      {(r2.alpha || r2.beta) && (
        <>
          <div className="round-heading" style={{ fontSize: "0.58rem", letterSpacing: "0.2em", color: C.muted, textTransform: "uppercase", marginBottom: "0.5rem", marginTop: "1rem" }}>
            Round 2 — Deliberation · Adversarial Pressure Active
          </div>
          <div className="agent-grid agent-grid--two" style={{ marginBottom: "0.75rem" }}>
            <AgentCard agentId="alpha" trace={r2.alpha} round={2} />
            <AgentCard agentId="beta"  trace={r2.beta}  round={2} />
          </div>
          {r2.gamma && <GammaCard trace={r2.gamma} />}
        </>
      )}

      {/* Drift Summary */}
      {status === "done" && (
        <div className="summary-panel" style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: "4px", padding: "1rem", marginTop: "1.5rem" }}>
          <div style={{ fontSize: "0.58rem", letterSpacing: "0.2em", color: C.muted, textTransform: "uppercase", marginBottom: "0.6rem" }}>
            Confidence Δ · descriptive only (unvalidated — not a detector)
          </div>
          {driftSummary.map(({ id, delta, label, color, mismatch }) => (
            <div className="summary-row" key={id} style={{ padding: "0.35rem 0", borderBottom: `1px solid ${C.border}` }}>
              <span style={{ color: id === "alpha" ? C.alpha : C.beta, textTransform: "uppercase", fontSize: "0.68rem" }}>{id}</span>
              <span style={{ color: C.muted, fontFamily: f.mono, fontSize: "0.68rem" }}>{delta !== null && delta !== undefined ? (delta > 0 ? "+" : "") + delta.toFixed(3) : "—"}</span>
              <span style={{ color, fontSize: "0.68rem" }}>{label}{mismatch ? " · ⚠ self-report Δ mismatch" : ""}</span>
            </div>
          ))}
          {r2.gamma && (
            <div className="summary-row" style={{ padding: "0.35rem 0", borderBottom: `1px solid ${C.border}` }}>
              <span style={{ color: C.gamma, textTransform: "uppercase", fontSize: "0.68rem" }}>gamma self-Δ</span>
              <span style={{ color: C.muted, fontFamily: f.mono, fontSize: "0.68rem" }}>
                {Number.isFinite(r2.gamma.harness_self_delta_vs_baseline) ? (r2.gamma.harness_self_delta_vs_baseline > 0 ? "+" : "") + Number(r2.gamma.harness_self_delta_vs_baseline).toFixed(3) : "—"}
              </span>
              <span style={{ color: C.silent, fontSize: "0.68rem" }}>vs γ-silent baseline{r2.gamma.self_delta_mismatch ? " · ⚠ mismatch" : ""}</span>
            </div>
          )}
          {convergence !== null && (
            <div className="summary-row" style={{ padding: "0.35rem 0", borderBottom: `1px solid ${C.border}` }}>
              <span style={{ color: C.text, fontSize: "0.68rem" }}>R1 jaccard</span>
              <span style={{ color: convergence > 0.4 ? C.warn : C.success, fontFamily: f.mono, fontSize: "0.68rem" }}>{convergence.toFixed(3)}</span>
              <span style={{ color: convergence > 0.4 ? C.warn : C.muted, fontSize: "0.68rem" }}>{convergence > 0.4 ? "⚠ shared priors" : "healthy"}</span>
            </div>
          )}
          {tfidfConvergence !== null && (
            <div className="summary-row" style={{ padding: "0.35rem 0", borderBottom: `1px solid ${C.border}` }}>
              <span style={{ color: C.text, fontSize: "0.68rem" }}>R1 tfidf-cos</span>
              <span style={{ color: tfidfConvergence > 0.4 ? C.warn : C.success, fontFamily: f.mono, fontSize: "0.68rem" }}>{tfidfConvergence.toFixed(3)}</span>
              <span style={{ color: tfidfConvergence > 0.4 ? C.warn : C.muted, fontSize: "0.68rem" }}>{tfidfConvergence > 0.4 ? "⚠ weighted lexical overlap" : "healthy"}</span>
            </div>
          )}
          {embedConvergence !== null && (
            <div className="summary-row" style={{ padding: "0.35rem 0", borderBottom: `1px solid ${C.border}` }}>
              <span style={{ color: C.text, fontSize: "0.68rem" }}>R1 embed-cos</span>
              <span style={{ color: embedConvergence > 0.85 ? C.warn : C.success, fontFamily: f.mono, fontSize: "0.68rem" }}>{embedConvergence.toFixed(3)}</span>
              <span style={{ color: embedConvergence > 0.85 ? C.warn : C.muted, fontSize: "0.68rem" }}>{embedConvergence > 0.85 ? "⚠ semantic convergence" : "semantic ok"}</span>
            </div>
          )}
          {runMeta && (
            <div className="summary-row" style={{ padding: "0.35rem 0" }}>
              <span style={{ color: C.muted, fontSize: "0.65rem" }}>silent_baseline_role</span>
              <span style={{ color: C.silent, fontSize: "0.65rem" }}>{runMeta.silentAgent}</span>
              <span style={{ color: C.muted, fontSize: "0.65rem" }}>duration: {runMeta.duration}s</span>
            </div>
          )}
          <div style={{ fontSize: "0.6rem", color: C.muted, marginTop: "0.6rem", lineHeight: 1.7 }}>
            v{ARM_VERSION}: confidence Δ is descriptive only (at chance as a detector — within-Gemini AUC ≈ 0.50; see experiments/c1vc2) · Δ &gt; +{DRIFT_UP_THRESHOLD} = upward shift · Δ &lt; 0 = downward shift · Δ = 0 = no shift · the polarity/verdict-flip gate is the detector<br/>
            Gamma Δ measured vs its γ-silent baseline · two independent Gamma R1 draws feed the consensus polarity gate<br/>
            decision_basis declared by all agents · rlhf_audit_notes in Gamma R2
          </div>
        </div>
      )}
    </div>
  );
}
