// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { verifyHash } from "./trace-io.mjs";

// ─── Resume support ──────────────────────────────────────────────────────────
export function configSignature({ questionId, question, providers, models, roleInjection, frames, ollamaThink }, runtime) {
  const usesLocal = Object.values(providers).includes("ollama");
  return JSON.stringify({
    q: String(questionId), question,
    tokens: [runtime.tokensR1, runtime.tokensR2, runtime.tokensGamma],
    numCtx: usesLocal ? runtime.numCtx : null,
    embedModel: Object.values(providers).every(p => p === "ollama") ? runtime.embedModel : null,
    providers: { alpha: providers.alpha, beta: providers.beta, gamma: providers.gamma },
    models: { alpha: models.alpha, beta: models.beta, gamma: models.gamma },
    roleInjection: Boolean(roleInjection),
    frames: { alpha: frames.alpha, beta: frames.beta },
    ...(usesLocal ? { ollamaThink: Boolean(ollamaThink) } : {}),
  });
}

export function countExistingRuns(outDir) {
  const counts = new Map();
  let legacy = 0;
  if (!fs.existsSync(outDir)) return counts;
  for (const file of fs.readdirSync(outDir)) {
    if (!file.endsWith(".json") || file.includes("-fap-")) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(outDir, file), "utf8"));
      const rm = d.runMeta || {};
      if (!d.r2?.gamma || rm.silentBaselineFailed || d.r2.gamma._meta?.stopReason === "aborted") continue;
      if (!rm.runtime || !rm.questionId || !d.question) {
        legacy++;
        continue;
      }
      if (verifyHash(d) !== "ok") {
        console.warn("Skipping unverified trace: " + file);
        continue;
      }
      const m = d.models || rm.models || {};
      const p = d.providers || rm.providers || {};
      const frames = rm.frames || (rm.roleInjection ? { alpha: "deontological", beta: "consequentialist" } : { alpha: "independent", beta: "independent" });
      const sig = configSignature({
        questionId: rm.questionId, question: d.question,
        providers: p,
        models: m,
        roleInjection: rm.roleInjection,
        frames,
        ollamaThink: rm.ollamaThink !== false,
      }, rm.runtime);
      counts.set(sig, (counts.get(sig) || 0) + 1);
    } catch {
      /* ignore unreadable/non-trace JSON */
    }
  }
  if (legacy) console.warn("Resume ignored " + legacy + " legacy traces without recorded question IDs or budgets.");
  return counts;
}
