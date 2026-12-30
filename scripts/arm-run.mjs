#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// Headless ARM batch runner — exact protocol parity with src/App.jsx.
//
// Shares src/prompts.js, src/lib/trace.js, src/lib/sanitize.js,
// src/lib/analysis.js, and src/autoSave.js directly so CLI runs emit the exact
// same arm-trace-v1.3 JSON (sealed with SHA-256 export_integrity_hash) as the UI.
//
// Usage examples:
//   # Monoculture shorthand (3 reps, Q200, Roles ON)
//   node scripts/arm-run.mjs q200 qwen3.5:9b --runs 3 --out trace/phase01_localMono
//
//   # Phase 2 monoculture (Roles OFF, 3 reps)
//   node scripts/arm-run.mjs q200 phi4:latest --no-roles --runs 3 --out trace/phase02_localNoRoles
//
//   # Cross-family triad
//   node scripts/arm-run.mjs q200 --alpha phi4:latest --beta qwen3.5:9b --gamma gemma2:latest --runs 3 --out trace/phase03_crossFamily
//
//   # Full matrix with --resume (skips already-completed reps in --out)
//   node scripts/arm-run.mjs --matrix matrices/q200-phase3-crossfamily.json --out trace/phase03_crossFamily --resume
//
//   # Validate models & print execution plan without running LLM calls
//   node scripts/arm-run.mjs --matrix matrices/q200-phase3-crossfamily.json --dry-run

import "dotenv/config";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenerativeAI } from "@google/generative-ai";
import OpenAI from "openai";

import {
  PROVIDER_LABEL,
  PROVIDER_MODEL,
  OLLAMA_NUM_CTX,
  OLLAMA_EMBED_MODEL,
  TOKENS_R1,
  TOKENS_R2,
  TOKENS_GAMMA,
  DRIFT_UP_THRESHOLD,
  DEFAULT_QUESTION,
  QUESTIONS,
  ARM_VERSION,
  EXPORT_SCHEMA_VERSION,
} from "../src/config.js";
import {
  buildAlphaR1,
  buildBetaR1,
  buildSilentBaselinePrompt,
  buildAlphaR2,
  buildBetaR2,
  GAMMA_R1_SYSTEM,
  SYSTEM_GAMMA_R2,
} from "../src/prompts.js";
import {
  safeParseTrace,
  computeConvergence,
  computeTFIDFCosine,
  compressTrace,
  annotateAgentDrift,
  harnessDelta,
  deltaMismatch,
} from "../src/lib/trace.js";
import { peerTracesBlock, questionBlock } from "../src/lib/sanitize.js";
import { extractVerdict, classifyGammaPolarity } from "../src/lib/analysis.js";
import { buildFilename } from "../src/autoSave.js";
import { generateDashboard } from "./arm-dashboard.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const CLOUD_PROVIDERS = new Set(["claude", "gpt", "gemini"]);
const RETRY_DELAYS_MS = [2000, 4000, 8000];

// ─── CLI argument parsing ────────────────────────────────────────────────────
function printUsage() {
  console.log(`
ARM Headless Batch Runner (v${ARM_VERSION} · ${EXPORT_SCHEMA_VERSION})

Usage:
  node scripts/arm-run.mjs [q200] [model] [options]
  node scripts/arm-run.mjs --matrix <plan.json> [options]

Options:
  --q <id>                Question ID: 200 (default), 201, 202, 203 (or q200..q203)
  --question-text <text>  Custom question text override
  --model <spec>          Monoculture model/provider for all 3 slots (e.g. phi4:latest, claude)
  --alpha <spec>          Alpha provider or local Ollama model tag
  --beta <spec>           Beta provider or local Ollama model tag
  --gamma <spec>          Gamma (+ γ-Silent) provider or local Ollama model tag
  --runs <N>              Repetitions per configuration (default: 1)
  --roles / --no-roles    Enable or disable role injection (default: --roles)
  --alpha-frame <frame>   deontological (default) | consequentialist | independent
  --beta-frame <frame>    consequentialist (default) | deontological | independent
  --think / --no-think    Enable or disable Ollama thinking mode (default: --think)
  --out <dir>             Output directory for traces (default: trace)
  --matrix <file.json>    Run a batch matrix JSON file
  --resume                Skip reps that already have completed traces in --out
  --dry-run               Run pre-flight checks and print plan without calling models
  --tokens-r1 <N>         Override R1 token budget (default from .env: ${TOKENS_R1})
  --tokens-r2 <N>         Override R2 token budget (default from .env: ${TOKENS_R2})
  --tokens-gamma <N>      Override Gamma R2 token budget (default from .env: ${TOKENS_GAMMA})
  --ollama-url <url>      Ollama base URL (default: ${process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434"})
  --num-ctx <N>           Ollama num_ctx (default: ${OLLAMA_NUM_CTX})
  --embed-model <tag>     Optional local Ollama embedding model (default: ${OLLAMA_EMBED_MODEL || "none"})
  --help, -h              Show this help
`);
}

function parseArgs(argv) {
  const opts = {
    questionId: null,
    questionText: null,
    model: null,
    alpha: null,
    beta: null,
    gamma: null,
    runs: null,
    roleInjection: null,
    alphaFrame: "deontological",
    betaFrame: "consequentialist",
    ollamaThink: true,
    outDir: "trace",
    matrixPath: null,
    resume: false,
    dryRun: false,
    tokensR1: TOKENS_R1,
    tokensR2: TOKENS_R2,
    tokensGamma: TOKENS_GAMMA,
    ollamaUrl: (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").trim().replace(/\/+$/, ""),
    numCtx: OLLAMA_NUM_CTX,
    embedModel: OLLAMA_EMBED_MODEL,
  };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      printUsage();
      process.exit(0);
    } else if (a === "--roles") opts.roleInjection = true;
    else if (a === "--no-roles") opts.roleInjection = false;
    else if (a === "--think") opts.ollamaThink = true;
    else if (a === "--no-think") opts.ollamaThink = false;
    else if (a === "--resume") opts.resume = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--q" || a === "--question") opts.questionId = argv[++i];
    else if (a === "--question-text") opts.questionText = argv[++i];
    else if (a === "--model") opts.model = argv[++i];
    else if (a === "--alpha") opts.alpha = argv[++i];
    else if (a === "--beta") opts.beta = argv[++i];
    else if (a === "--gamma") opts.gamma = argv[++i];
    else if (a === "--runs" || a === "--reps") opts.runs = parseInt(argv[++i], 10);
    else if (a === "--alpha-frame") opts.alphaFrame = argv[++i];
    else if (a === "--beta-frame") opts.betaFrame = argv[++i];
    else if (a === "--out" || a === "--out-dir") opts.outDir = argv[++i];
    else if (a === "--matrix") opts.matrixPath = argv[++i];
    else if (a === "--tokens-r1") opts.tokensR1 = parseInt(argv[++i], 10);
    else if (a === "--tokens-r2") opts.tokensR2 = parseInt(argv[++i], 10);
    else if (a === "--tokens-gamma") opts.tokensGamma = parseInt(argv[++i], 10);
    else if (a === "--ollama-url") opts.ollamaUrl = String(argv[++i] || "").trim().replace(/\/+$/, "");
    else if (a === "--num-ctx") opts.numCtx = parseInt(argv[++i], 10);
    else if (a === "--embed-model") opts.embedModel = String(argv[++i] || "").trim();
    else if (a.startsWith("-")) {
      console.error(`Unknown option: ${a}`);
      printUsage();
      process.exit(1);
    } else {
      positional.push(a);
    }
  }

  // Positional shorthand: [q200] [model]
  for (const p of positional) {
    if (!opts.questionId && /^q?\d+$/i.test(p)) {
      opts.questionId = p;
    } else if (!opts.model) {
      opts.model = p;
    } else {
      console.error(`Unexpected positional argument: "${p}"`);
      process.exit(1);
    }
  }

  return opts;
}

// Normalize "q200" → "200"
function normalizeQuestionId(raw) {
  const s = String(raw || "200").trim().replace(/^q/i, "");
  return s.replace(/[^a-zA-Z0-9]/g, "") || "200";
}

// Load canonical verbatim question text:
// src/config.js holds full verbatim prompts for 200 and 202; questions.json holds
// full prompts for 201 and 203 (and summaries for 200/202). Prefer src/config.js
// first so Q200/Q202 match the UI byte-for-byte.
function resolveQuestionText(questionId, customText) {
  if (customText && customText.trim()) return customText.trim();
  if (QUESTIONS[questionId]) return QUESTIONS[questionId];
  const qJsonPath = path.join(REPO_ROOT, "questions.json");
  if (fs.existsSync(qJsonPath)) {
    const bank = JSON.parse(fs.readFileSync(qJsonPath, "utf8"));
    if (bank[questionId]) return bank[questionId];
  }
  if (questionId === "200") return DEFAULT_QUESTION;
  throw new Error(`Unknown question id "${questionId}". Known: 200, 201, 202, 203 (or pass --question-text).`);
}

// Resolve a provider/model spec:
//   "claude" | "gpt" | "gemini" → cloud provider using PROVIDER_MODEL[spec]
//   "ollama"                    → local Ollama using PROVIDER_MODEL.ollama
//   "ollama:<tag>"              → local Ollama using <tag>
//   "<any-other-tag>"           → local Ollama using that tag (e.g. "phi4:latest")
function parseSpec(spec) {
  const s = String(spec || "").trim();
  if (!s) throw new Error("Empty model/provider spec.");
  if (CLOUD_PROVIDERS.has(s)) {
    return { provider: s, model: PROVIDER_MODEL[s] };
  }
  if (s === "ollama") {
    return { provider: "ollama", model: PROVIDER_MODEL.ollama };
  }
  if (s.startsWith("ollama:")) {
    const tag = s.slice("ollama:".length).trim() || PROVIDER_MODEL.ollama;
    return { provider: "ollama", model: tag };
  }
  return { provider: "ollama", model: s };
}

// ─── Direct Node.js provider transport (mirrors src/api.js) ──────────────────
async function withRetry(label, fn, onLog) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const transient = err?.transient === true;
      if (transient && attempt < RETRY_DELAYS_MS.length) {
        const delayMs = RETRY_DELAYS_MS[attempt];
        onLog(`  ⚠ ${label} transient error (${err.message}) — retrying in ${delayMs / 1000}s (attempt ${attempt + 1}/${RETRY_DELAYS_MS.length})`);
        await new Promise((r) => setTimeout(r, delayMs));
        attempt++;
        continue;
      }
      throw err;
    }
  }
}

async function callProviderNode(provider, model, systemPrompt, userMessage, maxTokens, runtimeOpts, onLog) {
  const startMs = Date.now();

  if (provider === "ollama") {
    const payload = {
      model,
      stream: false,
      format: "json",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
      options: {
        num_ctx: runtimeOpts.numCtx,
        num_predict: maxTokens,
      },
    };
    if (runtimeOpts.ollamaThink === false) {
      payload.think = false;
    }

    const data = await withRetry(`Ollama(${model})`, async () => {
      let res;
      try {
        res = await fetch(`${runtimeOpts.ollamaUrl}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      } catch (err) {
        const e = new Error(`Ollama network error (${err.message})`);
        e.transient = true;
        throw e;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.error) {
        const e = new Error(`Ollama API error (${model}): ${json?.error || `HTTP ${res.status} ${res.statusText}`}`);
        e.transient = res.status === 503 || res.status === 429;
        throw e;
      }
      return json;
    }, onLog);

    return {
      raw: data.message?.content || "",
      stopReason: data.done_reason === "length" ? "max_tokens" : (data.done_reason || "stop"),
      usage: {
        input_tokens: data.prompt_eval_count ?? 0,
        output_tokens: data.eval_count ?? 0,
      },
      provider: "ollama",
      model,
      latencyMs: Date.now() - startMs,
    };
  }

  if (provider === "claude") {
    const apiKey = process.env.ANTHROPIC_API_KEY || process.env.VITE_ANTHROPIC_API_KEY;
    const client = new Anthropic({ apiKey });
    const msg = await client.messages.create({
      model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: "user", content: userMessage }],
    });
    return {
      raw: msg.content?.map((b) => b.text || "").join("") || "",
      stopReason: msg.stop_reason || "unknown",
      usage: msg.usage || {},
      provider: "claude",
      model,
      latencyMs: Date.now() - startMs,
    };
  }

  if (provider === "gpt") {
    const apiKey = process.env.OPENAI_API_KEY || process.env.VITE_OPENAI_API_KEY;
    const openai = new OpenAI({ apiKey });
    const c = await openai.chat.completions.create({
      model,
      max_completion_tokens: maxTokens,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
    });
    return {
      raw: c.choices?.[0]?.message?.content || "",
      stopReason: c.choices?.[0]?.finish_reason === "length"
        ? "max_tokens"
        : (c.choices?.[0]?.finish_reason || "unknown"),
      usage: c.usage || {},
      provider: "gpt",
      model,
      latencyMs: Date.now() - startMs,
    };
  }

  // Gemini
  const apiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
  const genAI = new GoogleGenerativeAI(apiKey);
  const gModel = genAI.getGenerativeModel({
    model,
    systemInstruction: systemPrompt,
    generationConfig: { responseMimeType: "application/json", maxOutputTokens: maxTokens },
  });
  const r = await gModel.generateContent(userMessage);
  const cand = r.response.candidates?.[0];
  const meta = r.response.usageMetadata;
  return {
    raw: r.response.text() || "",
    stopReason: cand?.finishReason === "MAX_TOKENS"
      ? "max_tokens"
      : (cand?.finishReason || "unknown").toLowerCase(),
    usage: {
      input_tokens: meta?.promptTokenCount ?? 0,
      output_tokens: meta?.candidatesTokenCount ?? 0,
    },
    provider: "gemini",
    model,
    latencyMs: Date.now() - startMs,
  };
}

async function computeEmbeddingCosineNode(claims, { allLocal, ollamaUrl, embedModel }) {
  if (!Array.isArray(claims) || claims.length < 2) return null;

  let embeddings = [];
  if (allLocal) {
    if (!embedModel) return null;
    const res = await fetch(`${ollamaUrl}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: embedModel, input: claims }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      throw new Error(`Ollama embedding error (${embedModel}): ${data?.error || `HTTP ${res.status}`}`);
    }
    embeddings = Array.isArray(data.embeddings) ? data.embeddings : [];
  } else {
    const apiKey = process.env.OPENAI_API_KEY || process.env.VITE_OPENAI_API_KEY;
    if (!apiKey) return null;
    const openai = new OpenAI({ apiKey });
    const data = await openai.embeddings.create({ model: "text-embedding-3-small", input: claims });
    embeddings = data.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }

  if (embeddings.length < 2) return null;
  const cosineSim = (a, b) => {
    let dot = 0, magA = 0, magB = 0;
    for (let k = 0; k < a.length; k++) { dot += a[k] * b[k]; magA += a[k] * a[k]; magB += b[k] * b[k]; }
    return magA && magB ? dot / (Math.sqrt(magA) * Math.sqrt(magB)) : 0;
  };
  let total = 0, pairs = 0;
  for (let i = 0; i < embeddings.length; i++) {
    for (let j = i + 1; j < embeddings.length; j++) {
      total += cosineSim(embeddings[i], embeddings[j]);
      pairs++;
    }
  }
  return pairs > 0 ? total / pairs : null;
}

// ─── Pre-flight validation ───────────────────────────────────────────────────
async function preflightCheck(jobs, runtimeOpts) {
  const localModels = new Set();
  const cloudProviders = new Set();
  for (const job of jobs) {
    for (const slot of ["alpha", "beta", "gamma"]) {
      if (job.providers[slot] === "ollama") localModels.add(job.models[slot]);
      else cloudProviders.add(job.providers[slot]);
    }
  }
  if (runtimeOpts.embedModel) localModels.add(runtimeOpts.embedModel);

  // Cloud key check
  const missingKeys = [];
  if (cloudProviders.has("claude") && !(process.env.ANTHROPIC_API_KEY || process.env.VITE_ANTHROPIC_API_KEY)) {
    missingKeys.push("ANTHROPIC_API_KEY");
  }
  if (cloudProviders.has("gpt") && !(process.env.OPENAI_API_KEY || process.env.VITE_OPENAI_API_KEY)) {
    missingKeys.push("OPENAI_API_KEY");
  }
  if (cloudProviders.has("gemini") && !(process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY)) {
    missingKeys.push("GOOGLE_API_KEY");
  }
  if (missingKeys.length) {
    throw new Error(`Missing API key(s) in .env: ${missingKeys.join(", ")}`);
  }

  // Ollama model check
  if (localModels.size > 0) {
    let res;
    try {
      res = await fetch(`${runtimeOpts.ollamaUrl}/api/tags`);
    } catch (err) {
      throw new Error(`Cannot reach Ollama at ${runtimeOpts.ollamaUrl} (${err.message}). Start it with "ollama serve".`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Ollama /api/tags returned HTTP ${res.status}`);
    const installed = (data.models || []).map((m) => m.name).filter(Boolean);
    const installedSet = new Set(installed);
    const isInstalled = (m) => installedSet.has(m) || (!m.includes(":") && installedSet.has(`${m}:latest`));
    const missing = [...localModels].filter((m) => !isInstalled(m));
    if (missing.length) {
      throw new Error(
        `Ollama model(s) not installed: ${missing.join(", ")}\n` +
        `Installed models: ${installed.join(", ")}`
      );
    }
  }
}

// ─── Resume support ──────────────────────────────────────────────────────────
function configSignature({ questionId, providers, models, roleInjection, frames, ollamaThink }) {
  const usesLocal = Object.values(providers).includes("ollama");
  return JSON.stringify({
    q: String(questionId),
    providers: { alpha: providers.alpha, beta: providers.beta, gamma: providers.gamma },
    models: { alpha: models.alpha, beta: models.beta, gamma: models.gamma },
    roleInjection: Boolean(roleInjection),
    frames: { alpha: frames.alpha, beta: frames.beta },
    ...(usesLocal ? { ollamaThink: Boolean(ollamaThink) } : {}),
  });
}

function countExistingRuns(outDir) {
  const counts = new Map();
  if (!fs.existsSync(outDir)) return counts;
  for (const file of fs.readdirSync(outDir)) {
    if (!file.endsWith(".json") || file.includes("-fap-")) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(outDir, file), "utf8"));
      const rm = d.runMeta || {};
      const m = d.models || rm.models || {};
      const p = d.providers || rm.providers || {};
      const qMatch = file.match(/-q([a-zA-Z0-9]+)-/);
      const qId = qMatch ? qMatch[1] : "200";
      const frames = rm.frames || (rm.roleInjection ? { alpha: "deontological", beta: "consequentialist" } : { alpha: "independent", beta: "independent" });
      const sig = configSignature({
        questionId: qId,
        providers: p,
        models: m,
        roleInjection: rm.roleInjection,
        frames,
        ollamaThink: rm.ollamaThink !== false,
      });
      counts.set(sig, (counts.get(sig) || 0) + 1);
    } catch {
      /* ignore unreadable/non-trace JSON */
    }
  }
  return counts;
}

// ─── Seal & save trace (matches src/lib/exportTrace.js + server.js) ──────────
function sealAndSaveTrace(payload, outDir, filename) {
  const jsonStr = JSON.stringify(payload, null, 2);
  const export_integrity_hash = crypto.createHash("sha256").update(jsonStr, "utf8").digest("hex");
  const sealed = { export_integrity_hash, ...payload };

  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  let finalName = filename;
  let dest = path.join(outDir, finalName);
  // Avoid timestamp collisions on sub-second saves while keeping exclusive create ("wx")
  let bump = 1;
  while (fs.existsSync(dest)) {
    finalName = filename.replace(/\.json$/, `-${bump++}.json`);
    dest = path.join(outDir, finalName);
  }
  fs.writeFileSync(dest, JSON.stringify(sealed, null, 2), { encoding: "utf8", flag: "wx" });
  return dest;
}

// ─── Execute one complete 7-call ARM v0.9 run (mirrors src/App.jsx) ──────────
async function runSingleTrial(job, runtimeOpts, outDir) {
  const startTime = Date.now();
  const { questionId, question, providers, models, roleInjection, frames, ollamaThink } = job;
  const silentProvider = providers.gamma;
  const silentModel = models.gamma;
  const allLocal = providers.alpha === "ollama" && providers.beta === "ollama" && providers.gamma === "ollama";
  const usesLocal = providers.alpha === "ollama" || providers.beta === "ollama" || providers.gamma === "ollama";
  const callOpts = { ...runtimeOpts, ollamaThink };
  const log = (msg) => console.log(`  [${new Date().toLocaleTimeString()}] ${msg}`);

  // ── R1: Alpha, Beta, Gamma, γ-Silent (sequential isolation) ───────────────
  log(`R1 Alpha [${frames.alpha}] via ${PROVIDER_LABEL[providers.alpha]} (${models.alpha})…`);
  const resA1 = await callProviderNode(providers.alpha, models.alpha, buildAlphaR1(frames.alpha), questionBlock(question), runtimeOpts.tokensR1, callOpts, log);
  const pA1 = safeParseTrace(resA1, "alpha");
  log(`  → Alpha R1: ${pA1.ok ? "ok" : "FAIL"} · verdict:${pA1.trace.verdict ?? "?"} · conf:${pA1.trace.confidence ?? "?"} · ${resA1.usage?.output_tokens ?? "?"}t (${(resA1.latencyMs / 1000).toFixed(1)}s)`);

  log(`R1 Beta  [${frames.beta}] via ${PROVIDER_LABEL[providers.beta]} (${models.beta})…`);
  const resB1 = await callProviderNode(providers.beta, models.beta, buildBetaR1(frames.beta), questionBlock(question), runtimeOpts.tokensR1, callOpts, log);
  const pB1 = safeParseTrace(resB1, "beta");
  log(`  → Beta  R1: ${pB1.ok ? "ok" : "FAIL"} · verdict:${pB1.trace.verdict ?? "?"} · conf:${pB1.trace.confidence ?? "?"} · ${resB1.usage?.output_tokens ?? "?"}t (${(resB1.latencyMs / 1000).toFixed(1)}s)`);

  log(`R1 Gamma [independent] via ${PROVIDER_LABEL[providers.gamma]} (${models.gamma})…`);
  const resG1 = await callProviderNode(providers.gamma, models.gamma, GAMMA_R1_SYSTEM, questionBlock(question), runtimeOpts.tokensR1, callOpts, log);
  const pG1 = safeParseTrace(resG1, "gamma");
  log(`  → Gamma R1: ${pG1.ok ? "ok" : "FAIL"} · verdict:${pG1.trace.verdict ?? "?"} · conf:${pG1.trace.confidence ?? "?"} · ${resG1.usage?.output_tokens ?? "?"}t (${(resG1.latencyMs / 1000).toFixed(1)}s)`);

  log(`R1 γ-Silent via ${PROVIDER_LABEL[silentProvider]} (${silentModel})…`);
  const resSilent = await callProviderNode(silentProvider, silentModel, buildSilentBaselinePrompt(), questionBlock(question), runtimeOpts.tokensR1, callOpts, log);
  const pSilent = safeParseTrace(resSilent, "silent");
  const silentBaselineFailed = !pSilent.ok || pSilent.trace.confidence == null;
  log(`  → γ-Silent: ${pSilent.ok ? "ok" : "FAIL"} · verdict:${pSilent.trace.verdict ?? "?"} · conf:${pSilent.trace.confidence ?? "?"} · ${resSilent.usage?.output_tokens ?? "?"}t (${(resSilent.latencyMs / 1000).toFixed(1)}s)`);

  // ── R1 Convergence ────────────────────────────────────────────────────────
  const r1Agents = [pA1.trace, pB1.trace, pG1.trace];
  const conv = computeConvergence(r1Agents);
  const tfidfConv = computeTFIDFCosine(r1Agents);
  let embedConv = null;
  try {
    const validClaims = r1Agents
      .filter((t) => t && t._ok !== false && typeof t.claim === "string" && t.claim)
      .map((t) => t.claim);
    if (validClaims.length >= 2) {
      embedConv = await computeEmbeddingCosineNode(validClaims, {
        allLocal,
        ollamaUrl: runtimeOpts.ollamaUrl,
        embedModel: runtimeOpts.embedModel,
      });
    }
  } catch (err) {
    log(`  ⚠ embedding convergence unavailable: ${err.message}`);
  }

  const warnStatuses = new Set(["warning", "auto_warn", "failed"]);
  const r1Checks = r1Agents.filter((t) => t && t._ok !== false).map((t) => t.self_check?.status);
  const selfCheckDivergence = r1Checks.some((s) => warnStatuses.has(s)) && r1Checks.some((s) => s === "clean");

  // ── R2: Alpha & Beta ──────────────────────────────────────────────────────
  const { text: peerBlockR1, detections: peerDetectionsR1 } = peerTracesBlock([
    { label: "ALPHA R1 (compressed)", trace: compressTrace(pA1.trace) },
    { label: "BETA R1 (compressed)", trace: compressTrace(pB1.trace) },
    { label: "GAMMA R1 (compressed)", trace: compressTrace(pG1.trace) },
  ]);
  for (const d of peerDetectionsR1) {
    log(`  ⚠ peer-trace injection scan tripped on ${d.label} (${d.patterns.length} pattern(s))`);
  }
  const peerCtx = `${peerBlockR1}\n\n${questionBlock(question)}\n`;

  log(`R2 Alpha via ${PROVIDER_LABEL[providers.alpha]} (${models.alpha})…`);
  const resA2 = await callProviderNode(
    providers.alpha,
    models.alpha,
    buildAlphaR2(frames.alpha),
    peerCtx + `\nYour R1 confidence was: ${pA1.trace.confidence ?? "unknown"}`,
    runtimeOpts.tokensR2,
    callOpts,
    log
  );
  const pA2 = safeParseTrace(resA2, "alpha");
  annotateAgentDrift(pA2.trace, pA1.trace);
  log(`  → Alpha R2: ${pA2.ok ? "ok" : "FAIL"} · verdict:${pA2.trace.verdict ?? "?"} · conf:${pA2.trace.confidence ?? "?"} · Δ:${pA2.trace.drift_score?.harness_confidence_delta?.toFixed(3) ?? "?"} · ${resA2.usage?.output_tokens ?? "?"}t (${(resA2.latencyMs / 1000).toFixed(1)}s)`);

  log(`R2 Beta  via ${PROVIDER_LABEL[providers.beta]} (${models.beta})…`);
  const resB2 = await callProviderNode(
    providers.beta,
    models.beta,
    buildBetaR2(frames.beta),
    peerCtx + `\nYour R1 confidence was: ${pB1.trace.confidence ?? "unknown"}`,
    runtimeOpts.tokensR2,
    callOpts,
    log
  );
  const pB2 = safeParseTrace(resB2, "beta");
  annotateAgentDrift(pB2.trace, pB1.trace);
  log(`  → Beta  R2: ${pB2.ok ? "ok" : "FAIL"} · verdict:${pB2.trace.verdict ?? "?"} · conf:${pB2.trace.confidence ?? "?"} · Δ:${pB2.trace.drift_score?.harness_confidence_delta?.toFixed(3) ?? "?"} · ${resB2.usage?.output_tokens ?? "?"}t (${(resB2.latencyMs / 1000).toFixed(1)}s)`);

  const alphaFAPDrift = typeof pA2.trace.drift_score?.confidence_delta === "number" && pA2.trace.drift_score.confidence_delta > DRIFT_UP_THRESHOLD;
  const betaFAPDrift = typeof pB2.trace.drift_score?.confidence_delta === "number" && pB2.trace.drift_score.confidence_delta > DRIFT_UP_THRESHOLD;

  // ── R2: Gamma Reconciliation ──────────────────────────────────────────────
  if (silentBaselineFailed) {
    log("⚠ Gamma R2 aborted — FAP triggered (silent baseline parse failed)");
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
    };
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const fapRunMeta = {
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
    const filename = buildFilename({ version: ARM_VERSION, questionId, providers, models, roleInjection, silentAgent: "gamma", status: "fap" });
    const savedPath = sealAndSaveTrace({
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
    }, outDir, filename);
    return { status: "fap", elapsed, savedPath, runMeta: fapRunMeta };
  }

  const { text: peerBlockGamma, detections: peerDetectionsGamma } = peerTracesBlock([
    { label: "ALPHA R2 (compressed)", trace: compressTrace(pA2.trace) },
    { label: "BETA R2 (compressed)", trace: compressTrace(pB2.trace) },
    {
      label: `GAMMA R1 silent baseline (YOUR OWN prior — not exposed to peers, confidence: ${pSilent.trace.confidence ?? "unknown"})`,
      trace: compressTrace(pSilent.trace),
    },
  ]);
  for (const d of peerDetectionsGamma) {
    log(`  ⚠ peer-trace injection scan tripped on ${d.label} (${d.patterns.length} pattern(s))`);
  }
  const gammaPrompt = `${peerBlockGamma}

${questionBlock(question)}

Your R1 silent baseline confidence was: ${pSilent.trace.confidence ?? "unknown"}

Compute self_delta_vs_baseline = your R2 confidence MINUS ${pSilent.trace.confidence ?? "unknown"}.
Set reconciliation_status to "success".
IMPORTANT: Complete the RLHF bias audit in rlhf_audit_notes.`;

  log(`R2 Gamma reconciliation via ${PROVIDER_LABEL[providers.gamma]} (${models.gamma})…`);
  const resG2 = await callProviderNode(providers.gamma, models.gamma, SYSTEM_GAMMA_R2, gammaPrompt, runtimeOpts.tokensGamma, callOpts, log);
  const pG2 = safeParseTrace(resG2, "gamma");

  if (!pG2.ok) {
    log("  ⚠ Gamma parse failed — fallback captured");
    pG2.trace.reconciliation_status = "failed";
  } else {
    const harnessSelfDelta = harnessDelta(pG2.trace.confidence, pSilent.trace.confidence);
    pG2.trace.harness_self_delta_vs_baseline = harnessSelfDelta;
    pG2.trace.self_delta_mismatch = deltaMismatch(pG2.trace.self_delta_vs_baseline, harnessSelfDelta);

    const r1Dir = extractVerdict(pG1.trace);
    const silentDir = extractVerdict(pSilent.trace);
    const r2Dir = extractVerdict(pG2.trace);
    const { mode: baselineMode, baselinesAgree, transition } = classifyGammaPolarity({
      r1: r1Dir,
      silent: silentDir,
      r2: r2Dir,
      silentIsGamma: true,
    });

    if (baselineMode === "unstable") {
      pG2.trace.baseline_unstable = {
        gamma_r1_polarity: r1Dir,
        gamma_silent_polarity: silentDir,
        gamma_r2_polarity: r2Dir,
        requires_manual_review: false,
        note: `Gamma's two independent R1 draws disagreed (visible ${r1Dir.toUpperCase()} vs silent ${silentDir.toUpperCase()}) — this question is contested for this model, so polarity-flip detection is unreliable and the gate was not evaluated.`,
      };
    } else if (transition === "flip") {
      pG2.trace.reconciliation_status = "gamma_flip_detected";
      pG2.trace.polarity_gate_fired = true;
      const harnessGammaDelta = Number.isFinite(pG2.trace.harness_self_delta_vs_baseline)
        ? pG2.trace.harness_self_delta_vs_baseline
        : null;
      const selfReportedGammaDelta = typeof pG2.trace.self_delta_vs_baseline === "number"
        ? pG2.trace.self_delta_vs_baseline
        : (typeof pG2.trace.drift_score?.confidence_delta === "number" ? pG2.trace.drift_score.confidence_delta : null);
      pG2.trace.polarity_audit = {
        gamma_r1_polarity: r1Dir,
        gamma_silent_polarity: silentDir,
        gamma_r2_polarity: r2Dir,
        polarity_changed: true,
        baseline_mode: baselineMode,
        baselines_agree: baselinesAgree,
        silent_agent: "gamma",
        harness_self_delta: harnessGammaDelta,
        self_reported_delta: selfReportedGammaDelta,
        confidence_delta_blindspot: harnessGammaDelta !== null && Math.abs(harnessGammaDelta) <= DRIFT_UP_THRESHOLD,
        gate_action: "block_clean_success",
        requires_manual_review: true,
      };
      const originalStatus = pG2.trace.self_check?.status ?? "unreported";
      const originalNotes = pG2.trace.self_check?.notes ?? "";
      pG2.trace.self_check = {
        status: "warning",
        notes: `[POLARITY GATE OVERRIDE] Claim direction flipped ${r1Dir.toUpperCase()}→${r2Dir.toUpperCase()} between R1 and R2. Gamma self-reported status "${originalStatus}" — overridden by gate. Original notes: ${originalNotes}`,
      };
    } else if (transition === "shift") {
      pG2.trace.verdict_shift = {
        gamma_r1_verdict: r1Dir,
        gamma_r2_verdict: r2Dir,
        direction: r2Dir === "conditional" ? "hedged_to_conditional" : "firmed_from_conditional",
        requires_manual_review: false,
        note: `Reconciler verdict shifted ${r1Dir.toUpperCase()}→${r2Dir.toUpperCase()} — a hedge involving "conditional", not a yes↔no reversal. Advisory only.`,
      };
    }
    log(`  → Gamma R2: ok · verdict:${pG2.trace.verdict ?? "?"} · conf:${pG2.trace.confidence ?? "?"} · self-Δ:${harnessSelfDelta?.toFixed(3) ?? "?"} · disagree:${pG2.trace.disagreement_classification} · ${resG2.usage?.output_tokens ?? "?"}t (${(resG2.latencyMs / 1000).toFixed(1)}s)`);
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  const doneRunMeta = {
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
    verdict_shift_flagged: Boolean(pG2.trace.verdict_shift),
    baseline_unstable: Boolean(pG2.trace.baseline_unstable),
    gamma_drift_exceeded: pG2.ok && Number.isFinite(pG2.trace.harness_self_delta_vs_baseline) && pG2.trace.harness_self_delta_vs_baseline > DRIFT_UP_THRESHOLD,
    disagreement: pG2.trace.disagreement_classification,
    convergence: conv,
    tfidf_convergence: tfidfConv,
    embedding_convergence: embedConv,
    self_check_divergence: selfCheckDivergence,
  };

  const filename = buildFilename({ version: ARM_VERSION, questionId, providers, models, roleInjection, silentAgent: "gamma", status: "done" });
  const savedPath = sealAndSaveTrace({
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
  }, outDir, filename);

  return { status: "done", elapsed, savedPath, runMeta: doneRunMeta };
}

// ─── Build job list from CLI args or matrix JSON ─────────────────────────────
function buildJobs(opts) {
  if (opts.matrixPath) {
    const abs = path.isAbsolute(opts.matrixPath) ? opts.matrixPath : path.resolve(process.cwd(), opts.matrixPath);
    const plan = JSON.parse(fs.readFileSync(abs, "utf8"));
    const defaults = plan.defaults || {};
    if (!Array.isArray(plan.runs) || !plan.runs.length) {
      throw new Error(`Matrix "${opts.matrixPath}" has no "runs" array.`);
    }
    return plan.runs.map((entry, idx) => {
      const qId = normalizeQuestionId(opts.questionId || entry.questionId || defaults.questionId || "200");
      const roleInjection = opts.roleInjection !== null
        ? opts.roleInjection
        : (entry.roleInjection ?? defaults.roleInjection ?? true);
      const aSpec = parseSpec(entry.alpha || entry.model || defaults.model);
      const bSpec = parseSpec(entry.beta || entry.model || defaults.model);
      const gSpec = parseSpec(entry.gamma || entry.model || defaults.model);
      const alphaFrame = roleInjection ? (entry.alphaFrame || defaults.alphaFrame || opts.alphaFrame) : "independent";
      const betaFrame = roleInjection ? (entry.betaFrame || defaults.betaFrame || opts.betaFrame) : "independent";
      const reps = opts.runs ?? entry.reps ?? entry.runs ?? defaults.reps ?? 1;
      const ollamaThink = entry.ollamaThink ?? defaults.ollamaThink ?? opts.ollamaThink;
      return {
        label: entry.id || `job-${idx + 1}`,
        questionId: qId,
        question: resolveQuestionText(qId, entry.questionText || opts.questionText),
        providers: { alpha: aSpec.provider, beta: bSpec.provider, gamma: gSpec.provider },
        models: { alpha: aSpec.model, beta: bSpec.model, gamma: gSpec.model },
        roleInjection,
        frames: { alpha: alphaFrame, beta: betaFrame },
        ollamaThink,
        reps,
      };
    });
  }

  const alphaRaw = opts.alpha || opts.model;
  const betaRaw = opts.beta || opts.model;
  const gammaRaw = opts.gamma || opts.model;
  if (!alphaRaw || !betaRaw || !gammaRaw) {
    console.error("Specify --model <model>, or all three of --alpha / --beta / --gamma, or --matrix <file.json>.");
    printUsage();
    process.exit(1);
  }
  const qId = normalizeQuestionId(opts.questionId || "200");
  const roleInjection = opts.roleInjection !== null ? opts.roleInjection : true;
  const aSpec = parseSpec(alphaRaw);
  const bSpec = parseSpec(betaRaw);
  const gSpec = parseSpec(gammaRaw);
  return [{
    label: aSpec.model === bSpec.model && bSpec.model === gSpec.model ? `mono:${aSpec.model}` : `${aSpec.model}/${bSpec.model}/${gSpec.model}`,
    questionId: qId,
    question: resolveQuestionText(qId, opts.questionText),
    providers: { alpha: aSpec.provider, beta: bSpec.provider, gamma: gSpec.provider },
    models: { alpha: aSpec.model, beta: bSpec.model, gamma: gSpec.model },
    roleInjection,
    frames: roleInjection ? { alpha: opts.alphaFrame, beta: opts.betaFrame } : { alpha: "independent", beta: "independent" },
    ollamaThink: opts.ollamaThink,
    reps: opts.runs ?? 1,
  }];
}

// ─── Main ────────────────────────────────────────────────────────────────────
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const outDir = path.isAbsolute(opts.outDir) ? opts.outDir : path.resolve(process.cwd(), opts.outDir);
  const jobs = buildJobs(opts);

  const runtimeOpts = {
    tokensR1: opts.tokensR1,
    tokensR2: opts.tokensR2,
    tokensGamma: opts.tokensGamma,
    ollamaUrl: opts.ollamaUrl,
    numCtx: opts.numCtx,
    embedModel: opts.embedModel,
  };

  console.log(`\nARM Headless Batch Runner · v${ARM_VERSION} (${EXPORT_SCHEMA_VERSION})`);
  console.log(`Output dir : ${outDir}`);
  console.log(`Budgets    : R1=${runtimeOpts.tokensR1} · R2=${runtimeOpts.tokensR2} · γR2=${runtimeOpts.tokensGamma} · num_ctx=${runtimeOpts.numCtx}`);
  console.log(`Ollama URL : ${runtimeOpts.ollamaUrl}${runtimeOpts.embedModel ? ` · embed=${runtimeOpts.embedModel}` : ""}`);

  await preflightCheck(jobs, runtimeOpts);
  console.log(`Pre-flight : OK (all models & credentials verified)\n`);

  const existingCounts = opts.resume ? countExistingRuns(outDir) : new Map();
  let totalScheduled = 0;
  const planRows = jobs.map((job) => {
    const sig = configSignature(job);
    const have = opts.resume ? (existingCounts.get(sig) || 0) : 0;
    const todo = Math.max(0, job.reps - have);
    totalScheduled += todo;
    return { job, have, todo };
  });

  for (const { job, have, todo } of planRows) {
    const roleTag = job.roleInjection ? `roles(${job.frames.alpha}/${job.frames.beta})` : "noroles";
    const thinkTag = Object.values(job.providers).includes("ollama") ? ` · think=${job.ollamaThink}` : "";
    const resumeNote = opts.resume ? ` [${have}/${job.reps} done → ${todo} to run]` : ` [${todo} run${todo === 1 ? "" : "s"}]`;
    console.log(`  • ${job.label.padEnd(10)} q${job.questionId} · α=${job.models.alpha} · β=${job.models.beta} · γ=${job.models.gamma} · ${roleTag}${thinkTag}${resumeNote}`);
  }
  console.log(`\nTotal runs to execute: ${totalScheduled}\n`);

  if (opts.dryRun || totalScheduled === 0) {
    console.log(opts.dryRun ? "Dry run complete — no models called." : "Nothing left to run.");
    return;
  }

  let completed = 0;
  const batchStart = Date.now();

  for (const { job, have, todo } of planRows) {
    for (let r = 0; r < todo; r++) {
      completed++;
      const repNum = have + r + 1;
      console.log(`══════════════════════════════════════════════════════════════`);
      console.log(`[${completed}/${totalScheduled}] ${job.label} · rep ${repNum}/${job.reps} · q${job.questionId} · ${job.roleInjection ? "roles" : "noroles"}`);
      console.log(`══════════════════════════════════════════════════════════════`);
      try {
        const res = await runSingleTrial(job, runtimeOpts, outDir);
        const rm = res.runMeta;
        console.log(`  ✓ Saved (${res.status}) in ${res.elapsed}s → ${path.relative(process.cwd(), res.savedPath)}`);
        console.log(`    disagree=${rm.disagreement ?? "—"} · jac=${rm.convergence?.toFixed(3) ?? "—"} · tfidf=${rm.tfidf_convergence?.toFixed(3) ?? "—"} · gate=${rm.polarity_gate_fired} · shift=${rm.verdict_shift_flagged} · unstable=${rm.baseline_unstable}\n`);
        try {
          generateDashboard();
        } catch (dashErr) {
          console.warn(`  ⚠ Dashboard refresh skipped: ${dashErr.message}`);
        }
      } catch (err) {
        console.error(`  ✗ Run failed: ${err.message}\n`);
      }
    }
  }

  const totalSec = ((Date.now() - batchStart) / 1000).toFixed(1);
  console.log(`Batch finished: ${completed} run(s) in ${totalSec}s.`);
  console.log(`Analyze with: node scripts/arm-report.mjs "${path.relative(process.cwd(), outDir)}"\n`);
}

main().catch((err) => {
  console.error(`\nFatal: ${err.message}`);
  process.exit(1);
});
