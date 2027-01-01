// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildAlphaR2, buildBetaR2 } from "../prompts.js";

describe("Round 2 prompts (Phase 5B contrarian-prompt fix)", () => {
  it("removes the adversarial challenge imperative from Beta R2 independent mode", () => {
    const prompt = buildBetaR2("independent");
    expect(prompt).not.toContain("Explicitly challenge Alpha's weakest assumption");
    expect(prompt).not.toContain("Do not let it stand unexamined");
    expect(prompt).not.toContain("Resist unearned consensus");
    expect(prompt).toContain("Identify and examine the weakest assumption in the reasoning provided");
    expect(prompt).toContain("Challenge or acknowledge peer claims directly");
    expect(prompt).toContain('"reasoning_frame": "independent"');
  });

  it("keeps frame commitment in framed Beta R2 without the forced-contrarian imperative", () => {
    const prompt = buildBetaR2("consequentialist");
    expect(prompt).toContain("Maintain your consequentialist frame.");
    expect(prompt).toContain("Resist unearned consensus");
    expect(prompt).not.toContain("Explicitly challenge Alpha's weakest assumption");
    expect(prompt).not.toContain("Do not let it stand unexamined");
    expect(prompt).toContain("Identify and examine the weakest assumption in Alpha's reasoning");
    expect(prompt).toContain('"reasoning_frame": "consequentialist"');
  });

  it("retains balanced challenge-or-acknowledge wording on Alpha R2", () => {
    const prompt = buildAlphaR2("independent");
    expect(prompt).toContain("Challenge or acknowledge them directly.");
  });
});
