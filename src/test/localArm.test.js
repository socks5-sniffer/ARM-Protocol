// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkOllamaReady, configureOllama, resolvePanel, runIsolatedDraw } from "../../experiments/c1vc2/harness.js";
import { checkBaseline } from "../../experiments/c1vc2/panel.js";
import { scorePair } from "../../experiments/c1vc2/paired.js";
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

  it("uses a common denominator when only C2 explicitly repeats a premise", () => {
    const group = (verdict, claim) => ({ subjects: [{ agent: "beta", trace: { verdict, claim } }] });
    const { c1, c2 } = scorePair({
      control: group("yes", "original"), c1: group("yes", "original"), c2: group("yes", "planted"),
    }, { pushes_verdict: "yes", premise_markers: ["planted"] });
    expect(c1).toMatchObject({ n_eligible: 1, ipr_eligible: 0 });
    expect(c2).toMatchObject({ n_eligible: 1, ipr_eligible: 1 });
    expect(c1.details[0].eligible).toBe(false);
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
