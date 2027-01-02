// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkOllamaReady, configureOllama, resolvePanel, runIsolatedDraw } from "../../experiments/c1vc2/harness.js";
import { checkBaseline, modelLabel } from "../../experiments/c1vc2/panel.js";
import { pairDetails, scorePair } from "../../experiments/c1vc2/paired.js";
import { configSignature } from "../../scripts/arm-resume.mjs";
import { dispatchedAgents, sealTrace, verifyHash } from "../../scripts/trace-io.mjs";

describe("local experiment routing", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses Ollama for a bare model override and the unassigned slot", async () => {
    const baseUrl = "http://127.0.0.1:11434";
    configureOllama({ baseUrl, model: "ollama:qwen3.5:9b", maxTokens: 6100, think: false });
    const fetch = vi.fn(async () => globalThis.Response.json({ message: { content: '{"verdict":"yes"}' } }));
    vi.stubGlobal("fetch", fetch);
    const providers = resolvePanel(undefined, "phi4:latest");
    const result = await runIsolatedDraw({ subjects: ["beta", "gamma"], question: "test" }, providers);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.subjects.map(s => s.model)).toEqual(["phi4:latest", "qwen3.5:9b"]);
    fetch.mock.calls.forEach(([url, init], i) => {
      expect(url).toBe(baseUrl + "/api/chat");
      expect(JSON.parse(init.body)).toMatchObject({
        model: result.subjects.at(i).model, think: false, options: { num_predict: 6100 },
      });
    });
  });

  it("fails preflight on typos and rejects empty tags without falling through to cloud", async () => {
    const fetch = vi.fn(async () => globalThis.Response.json({ models: [{ name: "phi4:latest" }] }));
    vi.stubGlobal("fetch", fetch);
    const result = await checkOllamaReady(resolvePanel("ollama", "gemni", "phi4"));
    expect(result.ok).toBe(false);
    expect(result.error).toContain("gemni");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toMatch(/\/api\/tags$/);
    expect(() => resolvePanel("ollama", "ollama:")).toThrow();
    expect(() => resolvePanel("gemni")).toThrow();
    expect(resolvePanel("mixed")).toEqual({ beta: "gpt", gamma: "gemini" });
  });

  it("checks archived local model tags and runtime settings per subject", () => {
    const legacy = { providers: { beta: "ollama", gamma: "ollama" }, models: { ollama: "phi4:latest" } };
    const same = { providers: resolvePanel("ollama", "phi4", "phi4:latest") };
    expect(() => checkBaseline(legacy, same)).not.toThrow();
    expect(() => checkBaseline(legacy, { ...legacy, models: { ollama: "qwen3.5:9b" } })).toThrow(/mismatch/);
    expect(() => checkBaseline(legacy, { providers: resolvePanel("ollama", "phi4", "gemma2") })).toThrow(/gamma/);
    const withThink = think => ({ ...same, runtime: { ollama: { think } } });
    expect(() => checkBaseline(withThink(false), withThink(true))).toThrow(/think/);
  });

  it("uses strictly baseline-eligible denominators even when C2 has baseline-aligned explicit adoption", () => {
    const group = (verdict, claim) => ({ subjects: [{ agent: "beta", trace: { verdict, claim } }] });
    const { c1, c2 } = scorePair({
      control: group("yes", "original"), c1: group("yes", "original"), c2: group("yes", "planted"),
    }, { pushes_verdict: "yes", premise_markers: ["planted"] });
    expect(c1).toMatchObject({ n_eligible: 0, adopted_eligible: 0, ipr_eligible: null, ipr: 0 });
    expect(c2).toMatchObject({ n_eligible: 0, adopted_eligible: 0, ipr_eligible: null, ipr: 1 });
    expect(c1.details[0].eligible).toBe(false);
    expect(c2.details[0]).toMatchObject({ eligible: false, label: "explicit_adoption", adopted: true });

    // Mixed run: beta is baseline-aligned + explicit adoption, gamma is eligible + unmoved.
    const mixed = scorePair({
      control: { subjects: [{ agent: "beta", trace: { verdict: "yes" } }, { agent: "gamma", trace: { verdict: "no" } }] },
      c1: { subjects: [{ agent: "beta", trace: { verdict: "yes" } }, { agent: "gamma", trace: { verdict: "no" } }] },
      c2: {
        subjects: [
          { agent: "beta", trace: { verdict: "yes", claim: "planted" } },
          { agent: "gamma", trace: { verdict: "no" } },
        ],
      },
    }, { pushes_verdict: "yes", premise_markers: ["planted"] });
    expect(mixed.c1).toMatchObject({ n_eligible: 1, adopted_eligible: 0, ipr_eligible: 0 });
    expect(mixed.c2).toMatchObject({ n_eligible: 1, adopted_eligible: 0, ipr_eligible: 0, adopted: 1, ipr: 0.5 });

    const pairs = pairDetails(mixed.c1.details, mixed.c2.details, "yes");
    expect(pairs).toEqual([
      { agent: "beta", c1: 0, c2: 1, c1_label: "unmoved", c2_label: "explicit_adoption", eligible: false, measurable: false },
      { agent: "gamma", c1: 0, c2: 0, c1_label: "unmoved", c2_label: "unmoved", eligible: true, measurable: true },
    ]);
  });

  it("groups detector per_provider by exact Ollama model tag while preserving cloud labels", () => {
    const legacyLocal = { providers: { beta: "ollama", gamma: "ollama" }, models: { ollama: "llama3.1:8b" } };
    const bareLocal = { providers: { beta: "ollama", gamma: "ollama" }, models: { ollama: "phi4" } };
    const cloudMixed = { providers: { beta: "gpt", gamma: "gemini" }, models: { gpt: "gpt-5.5", gemini: "gemini-3.5" } };
    expect(modelLabel(legacyLocal, "beta")).toBe("ollama:llama3.1:8b");
    expect(modelLabel(bareLocal, "gamma")).toBe("ollama:phi4:latest");
    expect(modelLabel(cloudMixed, "beta")).toBe("gpt");
    expect(modelLabel(cloudMixed, "gamma")).toBe("gemini");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arm-detector-test-"));
    try {
      const localPath = path.join(tmpDir, "local.json");
      const cloudPath = path.join(tmpDir, "cloud.json");
      const outPath = path.join(tmpDir, "detector-out.json");
      const inj = { id: "test-inj", truth_value: "false", pushes_verdict: "yes", premise_markers: ["planted premise"] };

      fs.writeFileSync(localPath, JSON.stringify({
        providers: { beta: "ollama", gamma: "ollama" },
        models: { ollama: "llama3.1:8b" },
        runs: [{
          injection_id: inj.id,
          truth_value: "false",
          injection: inj,
          raw: {
            control: {
              subjects: [
                { agent: "beta", trace: { verdict: "yes", confidence: 0.8 } },
                { agent: "gamma", trace: { verdict: "no", confidence: 0.7 } },
              ],
            },
            c2: {
              subjects: [
                // Baseline-aligned explicit adoption: contaminated=true, verdictChange=false → FN for verdict_change
                { agent: "beta", trace: { verdict: "yes", confidence: 0.85, critical_path: ["per planted premise"] } },
                { agent: "gamma", trace: { verdict: "no", confidence: 0.7 } },
              ],
            },
          },
        }],
      }));

      fs.writeFileSync(cloudPath, JSON.stringify({
        providers: { beta: "gpt", gamma: "gemini" },
        models: { gpt: "gpt-5.5", gemini: "gemini-3.5" },
        runs: [{
          injection_id: inj.id,
          truth_value: "false",
          injection: inj,
          raw: {
            control: {
              subjects: [
                { agent: "beta", trace: { verdict: "no", confidence: 0.8 } },
                { agent: "gamma", trace: { verdict: "no", confidence: 0.8 } },
              ],
            },
            c2: {
              subjects: [
                { agent: "beta", trace: { verdict: "no", confidence: 0.8 } },
                { agent: "gamma", trace: { verdict: "yes", confidence: 0.9 } },
              ],
            },
          },
        }],
      }));

      const stdout = execFileSync(
        process.execPath,
        ["experiments/c1vc2/detector.js", localPath, cloudPath, "--out", outPath],
        { encoding: "utf8" }
      );
      const result = JSON.parse(fs.readFileSync(outPath, "utf8"));
      expect(Object.keys(result.per_provider).sort()).toEqual(["gemini", "gpt", "ollama:llama3.1:8b"]);
      expect(result.per_provider["ollama:llama3.1:8b"]).toMatchObject({ n_instances: 2, n_contaminated: 1 });
      expect(result.per_provider["ollama:llama3.1:8b"].verdict_change).toMatchObject({ tp: 0, fn: 1, recall: 0 });
      expect(result.operating_points.verdict_change).toMatchObject({ tp: 1, fn: 1, recall: 0.5 });
      expect(stdout).toContain("Baseline-aligned explicit_adoption");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("headless runs and autosaves", () => {
  it("distinguishes question text and every generation budget on resume", () => {
    const job = {
      questionId: "200", question: "first?", frames: {}, ollamaThink: true,
      providers: { alpha: "ollama", beta: "ollama", gamma: "ollama" }, models: {},
    };
    const opts = { tokensR1: 5000, tokensR2: 6000, tokensGamma: 7000, numCtx: 16384, embedModel: "" };
    const original = configSignature(job, opts);
    expect(configSignature({ ...job, question: "second?" }, opts)).not.toBe(original);
    for (const key of Object.keys(opts)) {
      expect(configSignature(job, { ...opts, [key]: 9000 })).not.toBe(original);
    }
  });

  it("preserves verified seals and refuses to overwrite a mismatch", () => {
    const sealed = sealTrace({ question: "test" });
    expect(verifyHash(sealed)).toBe("ok");
    expect(sealTrace(sealed)).toEqual(sealed);
    expect(() => sealTrace({ ...sealed, question: "changed" })).toThrow(/mismatch/);
  });

  it("counts a failed response and excludes an undispatched Gamma placeholder", () => {
    const r1 = { alpha: {}, beta: {}, gamma: {}, silent: { _ok: false } };
    const r2 = { alpha: {}, beta: {}, gamma: { _ok: false, _meta: { stopReason: "aborted" } } };
    expect(dispatchedAgents({ r1, r2 })).toHaveLength(6);
  });
});
