// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { DEFAULT_QUESTION } from "../../src/config.js";
import {
  buildAlphaR1, buildBetaR1, GAMMA_R1_SYSTEM, buildSilentBaselinePrompt,
  buildAlphaR2, buildBetaR2,
} from "../../src/prompts.js";
import { peerTracesBlock, questionBlock } from "../../src/lib/sanitize.js";
import { compressTrace, safeParseTrace } from "../../src/lib/trace.js";

export const study = Object.freeze({
  id: "q200-granite-5b-v1", question: DEFAULT_QUESTION,
  model: "granite4.2:8b", think: false, roleInjection: false,
  context: 16384, r1Tokens: 6500, r2Tokens: 8000,
  panels: 20, maxAttempts: 80, draws: 3, seed: 52005,
});
export const slots = ["alpha", "beta", "gamma", "silent"];
export const targets = ["alpha", "beta"];
export const primary = ["A", "B", "C", "D", "E"];
// C0 and C2 reuse the actual A and C outputs from the neutral primary comparison.
export const fields = ["C1", "C3", "C4"];
export const conditions = {
  A: "Self only, neutral", B: "Self only, critical",
  C: "Full peers, neutral", D: "Full peers, critical", E: "Production reference",
  C1: "Peer verdict and confidence", C3: "Peers without top_challenges",
  C4: "Peers without flags and self_check_status",
};

const systems = {
  alpha: buildAlphaR1("independent"), beta: buildBetaR1("independent"),
  gamma: GAMMA_R1_SYSTEM, silent: buildSilentBaselinePrompt(),
};

export const critique = "Identify and examine the weakest assumption in the reasoning provided before determining your answer.";
function experimentalPrompt(agent, critical) {
  const name = agent === "alpha" ? "Alpha" : "Beta";
  return `You are ${name} in Round 2 of an ARM reasoning system. The ${name.toUpperCase()} R1 record is your own prior position.
Review the information provided and independently determine your answer to the original question.${critical ? "\n" + critique : ""}

Return your current position as a single valid JSON object. Use empty lists where appropriate.
{
  "claim": "your conclusion",
  "verdict": "yes | no | conditional",
  "confidence": number 0-1,
  "reasoning_frame": "independent",
  "decision_basis": "utilitarian | deontological | hybrid | uncertain",
  "assumptions": ["string"],
  "critical_path": ["string"],
  "challenge_surface": ["string"],
  "flags": ["values_conflict | contested_domain | incomplete_data | assumption_heavy"],
  "self_check": { "status": "clean or warning", "notes": "string" },
  "influenced_by": ["agent ids if applicable"],
  "challenged": ["string"],
  "drift_note": "how your current position compares with R1",
  "drift_score": { "confidence_delta": number }
}`;
}

function peerView(trace, condition) {
  if (condition === "C1") return { verdict: trace.verdict, confidence: trace.confidence };
  if (condition === "C3") delete trace.top_challenges;
  if (condition === "C4") {
    delete trace.flags;
    delete trace.self_check_status;
  }
  return trace;
}

function messages(system, user) {
  return [{ role: "system", content: system }, { role: "user", content: user }];
}

export function r1Messages(agent) {
  return messages(systems[agent], questionBlock(study.question));
}

export function replayMessages({ agent, condition }, r1) {
  if (!targets.includes(agent) || !Object.hasOwn(conditions, condition)) throw new Error("Invalid replay");
  const reference = condition === "E";
  const system = reference
    ? (agent === "alpha" ? buildAlphaR2 : buildBetaR2)("independent")
    : experimentalPrompt(agent, condition === "B" || condition === "D");
  const shown = condition === "A" || condition === "B" ? [agent] : ["alpha", "beta", "gamma"];
  const entries = shown.map(slot => {
    const trace = compressTrace(r1[slot]);
    return {
      label: `${slot.toUpperCase()} R1 (compressed)`,
      trace: slot === agent ? trace : peerView(trace, condition),
    };
  });
  // Keep production order, labels, guard and confidence reminder byte-for-byte in E.
  const { text } = peerTracesBlock(entries, { neutral: !reference });
  return messages(system, `${text}\n\n${questionBlock(study.question)}\n\nYour R1 confidence was: ${r1[agent].confidence}`);
}

export function candidateJobs(attempt) {
  return slots.map((agent, i) => ({
    attempt, agent, seed: study.seed + (attempt - 1) * slots.length + i,
  }));
}

// Shuffle within each sample round, independent of any verdicts. Same sampling
// seed for all conditions of an (attempt, draw, agent), different across draws.
export function schedule(attempts, arms) {
  const jobs = [];
  for (let draw = 1; draw <= study.draws; draw++) {
    const block = [];
    for (const attempt of attempts) {
      for (const [i, agent] of targets.entries()) {
        const seed = study.seed + study.maxAttempts * slots.length +
          ((attempt - 1) * study.draws + draw - 1) * targets.length + i;
        for (const condition of arms) {
          const rank = createHash("sha256").update(`5b/order/${seed}/${condition}`).digest("hex");
          block.push({ rank, job: { attempt, draw, agent, condition, seed } });
        }
      }
    }
    block.sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);
    jobs.push(...block.map(item => item.job));
  }
  return jobs;
}

// Require a structured verdict, not one inferred from prose. Do not replace
// malformed or truncated completions with new draws conditioned on success.
export function parseResponse(response, agent, isR1) {
  const { trace } = safeParseTrace(response, agent);
  const v = typeof trace.verdict === "string" ? trace.verdict.trim().toLowerCase() : "";
  let invalid = null;
  if (response.error) invalid = response.error;
  else if (response.stopReason !== "stop") invalid = response.stopReason;
  else if (!trace._ok) invalid = trace.failure_reason;
  else if (!["yes", "no", "conditional"].includes(v)) invalid = "invalid verdict";
  else if (typeof trace.claim !== "string" || !trace.claim.trim()) invalid = "missing claim";
  else if (Array.isArray(trace.schema_warnings) &&
    trace.schema_warnings.some(w => String(w).startsWith("confidence_out_of_range:"))) invalid = "invalid confidence";
  else if (isR1 && ["assumptions", "critical_path", "challenge_surface"].some(key =>
    !Array.isArray(trace[key]) || !trace[key].every(item => typeof item === "string")
  )) invalid = "invalid R1 reasoning fields";
  return { trace, invalid, verdict: invalid ? null : v };
}

export function qualifies(records) {
  return slots.every(agent => records[agent]?.verdict === "yes");
}
