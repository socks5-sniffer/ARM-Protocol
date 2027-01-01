// SPDX-License-Identifier: Apache-2.0
import { request } from "node:http";
import { study } from "./design.mjs";

// Deliberately no provider dispatch, environment overrides, redirects or cloud SDKs.
function local(path, body) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1", port: 11434, path, agent: false,
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(body ? 900_000 : 15_000),
    }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", part => { text += part; });
      res.on("error", reject);
      res.on("end", () => {
        try {
          const data = JSON.parse(text);
          const error = String(data.error || "");
          if (path === "/api/chat" && /token repeat limit reached/i.test(error)) {
            resolve({ error });
          } else if (res.statusCode !== 200 || error) {
            reject(new Error(`Ollama ${path} HTTP ${res.statusCode}: ${error}`));
          } else {
            resolve(data);
          }
        } catch (err) { reject(err); }
      });
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

export async function preflight() {
  const { models } = await local("/api/tags");
  const model = models.find(m => m.name === study.model);
  if (!model?.digest || model.remote_model || model.remote_host) {
    throw new Error(`Expected the installed local model ${study.model}. No fallback allowed.`);
  }
  const { version } = await local("/api/version");
  if (!version) throw new Error("Ollama did not report its version.");
  return { model: study.model, digest: model.digest, version };
}

export async function generate(job, messages) {
  const options = {
    num_ctx: study.context, num_predict: job.condition ? study.r2Tokens : study.r1Tokens,
    seed: job.seed,
  };
  const started = Date.now();
  const data = await local("/api/chat", {
    model: study.model, stream: false, format: "json", think: study.think, messages, options,
  });
  if (!data.error && (data.model !== study.model || data.done !== true ||
    data.remote_model || data.remote_host || typeof data.message?.content !== "string")) {
    throw new Error("Incomplete response or unexpected Ollama model. Stopping before checkpoint.");
  }
  const raw = data.message?.content ?? "";
  if (data.message?.thinking?.trim() || /^\s*<think>/i.test(raw)) {
    throw new Error("Unexpected thinking output with think=false. Check the installed model.");
  }
  return {
    provider: "ollama", model: study.model, options, raw, error: data.error,
    stopReason: data.error ? "error" : data.done_reason === "length" ? "max_tokens" : (data.done_reason || "stop"),
    usage: { input_tokens: data.prompt_eval_count, output_tokens: data.eval_count },
    latencyMs: Date.now() - started,
  };
}
