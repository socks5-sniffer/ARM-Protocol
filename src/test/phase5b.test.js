// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// Pure fixtures only. This file never imports the runner or the model transport.
import { describe, expect, it } from "vitest";
import {
  candidateJobs, critique, fields, parseResponse, primary, qualifies,
  replayMessages, schedule, slots, study,
} from "../../experiments/phase5b/design.mjs";
import { analyze, observations } from "../../experiments/phase5b/analysis.mjs";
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
});
