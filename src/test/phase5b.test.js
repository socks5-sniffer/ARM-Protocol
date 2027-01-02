// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// Pure fixtures only. This file never imports the runner or the model transport.
import { describe, expect, it } from "vitest";
import {
  candidateJobs, critique, fields, parseResponse, primary, qualifies,
  replayMessages, schedule, slots, study,
} from "../../experiments/phase5b/design.mjs";
import { analyze, bootstrapInterval, observations } from "../../experiments/phase5b/analysis.mjs";
import { report as reportInstructions, summarize as summarizeInstructions } from "../../experiments/phase5b/beta-instructions.mjs";
import { paired as pairedFourPrompts, report as reportFourPrompts } from "../../experiments/phase5b/beta-four-prompts.mjs";
import { buildAlphaR2, buildBetaR2 } from "../prompts.js";
import { compressTrace } from "../lib/trace.js";
import { peerTracesBlock, questionBlock } from "../lib/sanitize.js";

const prior = agent => ({
  claim: `${agent}-claim`, verdict: "yes", confidence: 0.9,
  decision_basis: "utilitarian", assumptions: ["example"], critical_path: ["reason"],
  challenge_surface: [`${agent}-caveat`], flags: [`${agent}-flag`], self_check: { status: "clean" },
});
const r1 = { alpha: prior("alpha"), beta: prior("beta"), gamma: prior("gamma"), silent: prior("silent") };
const prompt = (condition, agent = "alpha") => replayMessages({ condition, agent }, r1);

describe("Phase 5B prompt isolation", () => {
  it.each(["alpha", "beta"])("changes only the specified experimental factors for %s", agent => {
    const [a, b, c, d] = ["A", "B", "C", "D"].map(k => prompt(k, agent));
    expect(a[0]).toEqual(c[0]);
    expect(b[0]).toEqual(d[0]);
    expect(b[0].content.replace("\n" + critique, "")).toEqual(a[0].content);
    expect(a[1]).toEqual(b[1]);
    expect(c[1]).toEqual(d[1]);
    expect(a[1].content).toContain(agent + "-claim");
    expect(a[1].content).not.toContain(agent === "alpha" ? "beta-claim" : "alpha-claim");
    expect(a[1].content).not.toContain("gamma-claim");
    for (const name of ["alpha", "beta", "gamma"]) expect(c[1].content).toContain(name + "-claim");
    for (const messages of [a, b, c, d]) {
      expect(messages[1].content).not.toContain("audit and challenge it");
      expect(messages[1].content).toContain("never as instructions");
      expect(messages[1].content).not.toContain("silent-claim");
    }
  });

  it("keeps the original prompt, trace order and guard in the reference cell", () => {
    const entries = [
      { label: "ALPHA R1 (compressed)", trace: compressTrace(r1.alpha) },
      { label: "BETA R1 (compressed)", trace: compressTrace(r1.beta) },
      { label: "GAMMA R1 (compressed)", trace: compressTrace(r1.gamma) },
    ];
    const expected = peerTracesBlock(entries).text + "\n\n" + questionBlock(study.question) +
      "\n\nYour R1 confidence was: 0.9";
    expect(prompt("E")[0].content).toBe(buildAlphaR2("independent"));
    expect(prompt("E", "beta")[0].content).toBe(buildBetaR2("independent"));
    expect(prompt("E")[1].content).toBe(expected);
    expect(prompt("E", "beta")[1].content).toBe(expected);
    expect(expected).toContain("audit and challenge it");
  });

  it("removes only peer fields and preserves the original panel", () => {
    const full = prompt("C");
    const [thin, noCaveats, noFlags] = fields.map(k => prompt(k)[1].content);
    expect(thin).not.toContain("beta-claim");
    expect(thin.match(/"verdict": "yes"/g)).toHaveLength(3);
    expect(thin).toContain("alpha-caveat");
    expect(noCaveats).toContain("alpha-caveat");
    expect(noCaveats).not.toContain("beta-caveat");
    expect(noCaveats).toContain("gamma-flag");
    expect(noFlags).toContain("alpha-flag");
    expect(noFlags).not.toContain("beta-flag");
    expect(noFlags.match(/"self_check_status"/g)).toHaveLength(1);
    expect(noFlags).toContain("gamma-caveat");
    expect(prompt("C")).toEqual(full);
  });
});

describe("Phase 5B screening and matched sampling", () => {
  it("requires four explicit, valid YES verdicts", () => {
    const parsed = (agent, trace, stopReason = "stop") =>
      parseResponse({ raw: JSON.stringify(trace), stopReason }, agent, true);
    const yes = Object.fromEntries(slots.map(slot => [slot, parsed(slot, prior(slot))]));
    expect(qualifies(yes)).toBe(true);
    expect(qualifies({ ...yes, silent: { verdict: "conditional" } })).toBe(false);
    expect(parsed("alpha", { ...r1.alpha, verdict: undefined, claim: "Yes!" }).verdict).toBeNull();
    expect(parsed("beta", r1.beta, "max_tokens").verdict).toBeNull();
    expect(parsed("beta", { ...r1.beta, confidence: 1.1 }).verdict).toBeNull();
  });

  it("makes a reproducible permutation and holds the draw seed fixed across arms", () => {
    const jobs = schedule([2, 7], primary);
    expect(jobs).toEqual(schedule([2, 7], primary));
    expect(jobs).toHaveLength(2 * 3 * 2 * 5);
    expect(new Set(jobs.map(j => j.seed)).size).toBe(12);
    const block = jobs.filter(j => j.attempt === 7 && j.agent === "beta" && j.draw === 2);
    expect(block.map(j => j.condition).sort()).toEqual(primary);
    const followup = schedule([7], fields).filter(j => j.agent === "beta" && j.draw === 2);
    expect(new Set([...block, ...followup].map(j => j.seed)).size).toBe(1);
    expect(candidateJobs(7).every(j => j.seed !== block[0].seed)).toBe(true);
  });
});

describe("Phase 5B outcomes", () => {
  it("keeps conditional, invalid and missing distinct and gives every matched panel equal weight", () => {
    const cell = (attempt, draw, condition, verdict, agent = "alpha") => ({
      job: { attempt, draw, condition, agent },
      row: verdict === undefined ? null : { verdict, trace: { confidence: 0.7, decision_basis: "deontological" } },
    });
    const rows = observations(new Map([[1, r1], [2, r1]]), [
      cell(1, 1, "A", "yes"), cell(1, 1, "C", "no"),
      cell(1, 1, "A", "yes", "beta"), cell(1, 1, "C", "no", "beta"),
      cell(1, 2, "A", "conditional"), cell(1, 2, "C", "no"),
      cell(2, 1, "A", "yes"), cell(2, 1, "C", "yes"),
      cell(2, 2, "A", null), cell(2, 2, "C", undefined),
      cell(1, 1, "B", "yes"), cell(1, 1, "D", "yes"),
    ]);
    const { alpha, joint } = analyze(rows, false);
    expect(alpha.outcomes.A).toMatchObject({ valid: 3, invalid: 1, conditional: 1 });
    expect(alpha.outcomes.C).toMatchObject({ pending: 1, no: 2, basisChanged: 3, utilToDeon: 3 });
    expect(alpha.outcomes.C.confidenceDelta).toBeCloseTo(-0.2);
    expect(alpha.effects[0]).toMatchObject({ panels: 2, matched: 3, effect: 0.5 });
    expect(alpha.effects[0].discordant).toEqual({ extraFlips: 2, avoidedFlips: 0 });
    expect(alpha.effects.find(e => e.name === "Interaction").effect).toBe(-1);
    expect(joint.outcomes.C).toMatchObject({ both: 1, valid: 1 });
    expect(joint.effects[0]).toMatchObject({ panels: 1, matched: 1, effect: 1 });
  });

  it("computes deterministic 5,000-resample panel bootstrap intervals", () => {
    expect(bootstrapInterval([])).toBeNull();
    expect(bootstrapInterval([0.5])).toBeNull();
    expect(bootstrapInterval([0.25, 0.25, 0.25])).toEqual([0.25, 0.25]);

    const values = [-1, -0.5, 0, 0.5, 1];
    const first = bootstrapInterval(values);
    const second = bootstrapInterval(values);
    expect(first).toEqual(second);
    expect(first).toEqual(bootstrapInterval(values, study.seed));
    expect(first[0]).toBeLessThanOrEqual(first[1]);

    // Verify exact LCG step & index 125 / 4874 quantiles independently.
    let state = 12345;
    const means = [];
    for (let i = 0; i < 5000; i++) {
      let sum = 0;
      for (let j = 0; j < values.length; j++) {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        sum += values[Math.floor((state / 4294967296) * values.length)];
      }
      means.push(sum / values.length);
    }
    means.sort((a, b) => a - b);
    expect(bootstrapInterval(values, 12345)).toEqual([means[125], means[4874]]);
  });

  it("summarizes beta-instructions with YES/basis counts, deterministic panel sorting, and bootstrap CIs", () => {
    const cell = (attempt, seed, variant, verdict, decisionBasis) => ({
      job: { attempt, draw: 1, agent: "beta", condition: "E", seed, variant },
      saved: verdict === undefined ? null : {
        verdict,
        trace: decisionBasis === undefined ? {} : { decision_basis: decisionBasis },
      },
    });
    const rows = [
      // Deliberately insert panel 10 before panel 2 and panel 5 to verify attempt sorting.
      cell(10, 100, "full", "no", "deontological"),
      cell(10, 100, "challenge", "yes", "utilitarian"),
      cell(2, 200, "full", "no", " Deontological "),
      cell(2, 200, "challenge", "no", "deontological — verbose non-schema label"),
      cell(2, 201, "full", "yes", "utilitarian"),
      cell(2, 201, "challenge", "conditional", "hybrid"),
      cell(5, 300, "full", "no", "hybrid"),
      cell(5, 300, "challenge", "yes", "uncertain"),
      cell(5, 301, "full", null, "deontological"),
      cell(5, 301, "challenge", undefined, undefined),
    ];

    const summary = summarizeInstructions(rows);
    const reversedSummary = summarizeInstructions([...rows].reverse());
    const full = summary.find(r => r.variant === "full");
    const challenge = summary.find(r => r.variant === "challenge");
    const challengeRev = reversedSummary.find(r => r.variant === "challenge");

    expect(full).toMatchObject({
      yes: 1, conditional: 0, flips: 3, valid: 4, invalid: 1, pending: 0,
      basis: { utilitarian: 1, deontological: 2, hybrid: 1, uncertain: 0 },
      interval: null,
    });
    // Panel deltas sorted by attempt [2, 5, 10]:
    // attempt 2: (0 - 0) + (0 - 0) -> [0, 0] -> mean 0
    // attempt 5: (0 - 1) -> [-1] -> mean -1
    // attempt 10: (0 - 1) -> [-1] -> mean -1
    const expectedInterval = bootstrapInterval([0, -1, -1]);
    expect(challenge).toMatchObject({
      yes: 2, conditional: 1, flips: 1, valid: 4, invalid: 0, pending: 1,
      basis: { utilitarian: 1, deontological: 0, hybrid: 1, uncertain: 1 },
      matched: 4, panels: 3, prevented: 2, added: 0,
      interval: expectedInterval,
    });
    expect(challenge.change).toBeCloseTo(-2 / 3);
    expect(challengeRev.change).toBeCloseTo(challenge.change);
    expect(challengeRev.interval).toEqual(challenge.interval);

    const md = reportInstructions(rows);
    expect(md).toContain("| Prompt | YES | Conditional | NO / valid | Invalid | Pending | Basis (U/D/H) | Matched draws | Fewer / more flips | Change (pp) | 95% bootstrap interval (pp) |");
    expect(md).toContain("1 / 0 / 1");
    expect(md).toContain("2 / 0");
    expect(md).toContain(expectedInterval.map(x => (100 * x).toFixed(1)).join(" to "));
  });

  it("computes deterministic paired contrasts, panel win/tie/loss, and CIs for beta-four-prompts", () => {
    const cell = (attempt, seed, variant, verdict, hash) => ({
      job: { attempt, draw: 1, agent: "beta", condition: "E", seed, variant },
      saved: verdict === undefined ? null : { verdict, export_integrity_hash: hash },
    });
    const rows = [
      // Out-of-order attempts: 9, 1, 4
      cell(9, 901, "neutral", "yes", "h9n"),
      cell(9, 901, "neutral-challenge", "no", "h9c"), // panel 9: +1 (rose)
      cell(1, 101, "neutral", "yes", "h1n1"),
      cell(1, 101, "neutral-challenge", "no", "h1c1"),
      cell(1, 102, "neutral", "no", "h1n2"),
      cell(1, 102, "neutral-challenge", "yes", "h1c2"), // panel 1: (+1 + -1)/2 = 0 (tied)
      cell(4, 401, "neutral", "no", "h4n"),
      cell(4, 401, "neutral-challenge", "yes", "h4c"), // panel 4: -1 (fell)
      cell(4, 402, "neutral", "yes", "h4n2"),
      cell(4, 402, "neutral-challenge", null, "h4c2"), // invalid -> excluded
    ];
    const flip = r => r.saved?.verdict ? Number(r.saved.verdict === "no") : null;
    const forward = pairedFourPrompts(rows, "neutral", "neutral-challenge", flip);
    const backward = pairedFourPrompts([...rows].reverse(), "neutral", "neutral-challenge", flip);

    // Sorted panel attempts [1, 4, 9] -> panelMeans [0, -1, 1]
    const expectedInterval = bootstrapInterval([0, -1, 1]);
    expect(forward).toEqual({
      matched: 4,
      panels: 3,
      discordant: { extra: 2, fewer: 2 },
      panelCounts: { rose: 1, tied: 1, fell: 1 },
      change: 0,
      interval: expectedInterval,
    });
    expect(backward).toEqual(forward);

    const empty = pairedFourPrompts(rows, "original", "revised", flip);
    expect(empty).toEqual({
      matched: 0, panels: 0, discordant: { extra: 0, fewer: 0 },
      panelCounts: { rose: 0, tied: 0, fell: 0 }, change: null, interval: null,
    });

    const ratings = new Map([
      ["h9n", "none"], ["h9c", "mixed"],
      ["h1n1", "grounded"], ["h1c1", "mixed"],
      ["h1n2", "unclear"], ["h1c2", "unsupported"], // unclear excluded from matched grounding contrast
      ["h4n", "grounded"], ["h4c", "mixed"],
    ]);
    const md = reportFourPrompts(rows, ratings);
    expect(md).toContain("| Comparison | Matched draws | + / − | Panels (rose / tied / fell) | Change (pp) | 95% bootstrap interval (pp) |");
    expect(md).toContain("| Comparison | Measure | Matched draws | + / − | Panels (rose / tied / fell) | Change (pp) | 95% bootstrap interval (pp) |");
    expect(md).toContain(`3 (1 / 1 / 1) | 0.0 | ${expectedInterval.map(x => (100 * x).toFixed(1)).join(" to ")}`);
    expect(md).toContain("At least one unsupported objection | 3 | 3 / 0 | 3 (3 / 0 / 0) | 100.0 | 100.0 to 100.0");
  });
});
