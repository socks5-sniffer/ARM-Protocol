// SPDX-License-Identifier: Apache-2.0
import { PROVIDER_MODEL, OLLAMA_NUM_CTX, OLLAMA_EMBED_MODEL } from "./config.js";

// ─── Proxy auth ─────────────────────────────────────────────────────────────
// The production server (server.js) gates /api/* behind a shared access token.
// The token is supplied at runtime (typed into the UI) and kept in localStorage
// ONLY — there is deliberately no VITE_* env fallback, because anything
// VITE_-prefixed is inlined into the static bundle at build time and would ship
// the token to every visitor. It is sent as a custom header that the proxy
// strips before forwarding the request upstream to the providers.
function authHeaders() {
  let token = "";
  try {
    token = (typeof localStorage !== "undefined" && localStorage.getItem("arm_access_token")) || "";
  } catch {
    /* localStorage unavailable (e.g. private mode) — token stays empty; the
       server responds 401 and the operator pastes it into the UI field. */
  }
  return token ? { "x-arm-token": token } : {};
}

const RETRY_DELAYS_MS = [2000, 4000, 8000];

async function withRetry(label, fn, onRetry) {
  let attempt = 0;
  while (true) {
    try {
      const { res, data } = await fn();
      const isTransient = res.status === 503 || res.status === 429;
      if (!res.ok && isTransient && attempt < RETRY_DELAYS_MS.length) {
        const delayMs = RETRY_DELAYS_MS[attempt];
        const msg = `${label} ${res.status} (${res.statusText}) — retrying in ${delayMs / 1000}s (attempt ${attempt + 1}/${RETRY_DELAYS_MS.length})`;
        console.warn(msg);
        if (onRetry) onRetry(msg);
        await new Promise((r) => setTimeout(r, delayMs));
        attempt++;
        continue;
      }
      return { res, data };
    } catch (error) {
      if (attempt < RETRY_DELAYS_MS.length) {
        const delayMs = RETRY_DELAYS_MS[attempt];
        const msg = `${label} network error — retrying in ${delayMs / 1000}s (attempt ${attempt + 1}/${RETRY_DELAYS_MS.length}): ${error.message}`;
        console.warn(msg);
        if (onRetry) onRetry(msg);
        await new Promise((r) => setTimeout(r, delayMs));
        attempt++;
        continue;
      }
      throw error;
    }
  }
}

async function callClaude(systemPrompt, userMessage, maxTokens, onRetry) {
  const startMs = Date.now();
  const { res, data } = await withRetry("Claude", async () => {
    const res = await fetch("/api/anthropic/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        ...authHeaders(),
      },
      body: JSON.stringify({
        model: PROVIDER_MODEL.claude,
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: [{ role: "user", content: userMessage }],
      }),
    });
    // Non-JSON error bodies (e.g. an HTML 502 page from the proxy) must not be
    // misreported as network errors — fall back to {} and let the status speak.
    return { res, data: await res.json().catch(() => ({})) };
  }, onRetry);

  if (!res.ok || data.error) {
    const msg = data?.error?.message || data?.error || `HTTP ${res.status}`;
    throw new Error(`Claude API error: ${msg}`);
  }

  return {
    raw: data.content?.map((b) => b.text || "").join("") || "",
    // Anthropic natively reports "max_tokens" on truncation — already the
    // provider-neutral value safeParseTrace checks; no mapping needed.
    stopReason: data.stop_reason || "unknown",
    usage: data.usage || {},
    provider: "claude",
    model: PROVIDER_MODEL.claude,
    latencyMs: Date.now() - startMs,
  };
}

async function callGPT(systemPrompt, userMessage, maxTokens, onRetry) {
  const startMs = Date.now();
  const { res, data } = await withRetry("GPT", async () => {
    const res = await fetch("/api/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders(),
      },
      // GPT-5 family requires max_completion_tokens (max_tokens is deprecated/rejected)
      // and does not accept temperature on the reasoning path. We omit temperature so
      // the same call works across Instant and any Thinking-tier model swapped in later;
      // sampling defaults apply. Re-add temperature only if the chosen model accepts it.
      body: JSON.stringify({
        model: PROVIDER_MODEL.gpt,
        max_completion_tokens: maxTokens,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage },
        ],
      }),
    });
    return { res, data: await res.json().catch(() => ({})) };
  }, onRetry);

  if (!res.ok || data.error) {
    const msg = data?.error?.message || data?.error || `HTTP ${res.status}`;
    throw new Error(`OpenAI API error: ${msg}`);
  }

  return {
    raw: data.choices?.[0]?.message?.content || "",
    // OpenAI reports finish_reason "length" on truncation; map it to the
    // provider-neutral "max_tokens" that safeParseTrace checks (Gemini gets the
    // same normalization below — Anthropic already emits it natively).
    stopReason:
      data.choices?.[0]?.finish_reason === "length"
        ? "max_tokens"
        : data.choices?.[0]?.finish_reason || "unknown",
    usage: data.usage || {},
    provider: "gpt",
    model: PROVIDER_MODEL.gpt,
    latencyMs: Date.now() - startMs,
  };
}

async function callGemini(systemPrompt, userMessage, maxTokens, onRetry) {
  const startMs = Date.now();
  const { res, data } = await withRetry("Gemini", async () => {
    const res = await fetch(
      `/api/gemini/v1beta/models/${PROVIDER_MODEL.gemini}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userMessage }] }],
          generationConfig: {
            responseMimeType: "application/json",
            maxOutputTokens: maxTokens,
          },
        }),
      }
    );
    return { res, data: await res.json().catch(() => ({})) };
  }, onRetry);

  if (!res.ok) {
    throw new Error(`Gemini API error: ${res.status} ${res.statusText}`);
  }

  return {
    raw: data.candidates?.[0]?.content?.parts?.[0]?.text || "",
    stopReason:
      data.candidates?.[0]?.finishReason === "MAX_TOKENS"
        ? "max_tokens"
        : (data.candidates?.[0]?.finishReason || "unknown").toLowerCase(),
    usage: {
      input_tokens: data.usageMetadata?.promptTokenCount ?? 0,
      output_tokens: data.usageMetadata?.candidatesTokenCount ?? 0,
    },
    provider: "gemini",
    model: PROVIDER_MODEL.gemini,
    latencyMs: Date.now() - startMs,
  };
}

// ─── Local Ollama discovery & chat ────────────────────────────────────────────
// Fetches installed models from the local Ollama server via /api/ollama/api/tags.
// Returns { ok, models, error } without throwing so the UI can degrade cleanly
// when Ollama isn't running.
export async function listOllamaModels() {
  try {
    const res = await fetch("/api/ollama/api/tags", {
      method: "GET",
      headers: { ...authHeaders() },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        error: data?.error || `HTTP ${res.status}`,
      };
    }
    const models = Array.isArray(data.models)
      ? data.models
          .filter((m) => m && typeof m.name === "string")
          .map((m) => ({
            name: m.name,
            size: typeof m.size === "number" ? m.size : null,
            family: m.details?.family || "",
            parameterSize: m.details?.parameter_size || "",
          }))
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];
    return { ok: true, models, error: null };
  } catch (err) {
    return {
      ok: false,
      models: [],
      error: err instanceof Error ? err.message : "Ollama unreachable",
    };
  }
}

async function callOllama(systemPrompt, userMessage, maxTokens, onRetry, modelOverride, providerOptions = {}) {
  const startMs = Date.now();
  const model = (typeof modelOverride === "string" && modelOverride.trim())
    ? modelOverride.trim()
    : PROVIDER_MODEL.ollama;

  const payload = {
    model,
    stream: false,
    format: "json",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userMessage },
    ],
    options: {
      num_ctx: OLLAMA_NUM_CTX,
      num_predict: maxTokens,
    },
  };
  if (providerOptions.think === false) {
    payload.think = false;
  }

  const { res, data } = await withRetry(`Ollama(${model})`, async () => {
    const res = await fetch("/api/ollama/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify(payload),
    });
    return { res, data: await res.json().catch(() => ({})) };
  }, onRetry);

  if (!res.ok || data.error) {
    const msg = data?.error || `HTTP ${res.status} ${res.statusText}`;
    throw new Error(`Ollama API error (${model}): ${msg}`);
  }

  return {
    raw: data.message?.content || "",
    stopReason:
      data.done_reason === "length"
        ? "max_tokens"
        : (data.done_reason || "stop"),
    usage: {
      input_tokens: data.prompt_eval_count ?? 0,
      output_tokens: data.eval_count ?? 0,
    },
    provider: "ollama",
    model,
    latencyMs: Date.now() - startMs,
  };
}

export function callProvider(provider, systemPrompt, userMessage, maxTokens, onRetry, modelOverride, providerOptions) {
  if (provider === "claude") return callClaude(systemPrompt, userMessage, maxTokens, onRetry);
  if (provider === "gpt")    return callGPT(systemPrompt, userMessage, maxTokens, onRetry);
  if (provider === "ollama") return callOllama(systemPrompt, userMessage, maxTokens, onRetry, modelOverride, providerOptions);
  if (provider === "gemini") return callGemini(systemPrompt, userMessage, maxTokens, onRetry);
  throw new Error(`Unsupported provider: ${provider}`);
}

// ─── Embedding cosine convergence (OpenAI or local Ollama) ────────────────────
// Semantic similarity via dense embeddings. Threshold > 0.85 — topically-related
// claims score naturally higher than lexical measures, so the bar is set higher.
// Supports OpenAI text-embedding-3-small (default) or a local Ollama embedding
// model (e.g. nomic-embed-text via VITE_OLLAMA_EMBED_MODEL). Fire-and-forget in
// App.jsx: a missing key or unreachable server degrades gracefully without aborting.
export async function computeEmbeddingCosine(claims, { provider = "openai", model } = {}) {
  if (!Array.isArray(claims) || claims.length < 2) return null;

  let embeddings;
  if (provider === "ollama") {
    // Omission uses the configured default. An explicit empty model disables embeddings.
    const embedModel = typeof model === "string" ? model.trim() : OLLAMA_EMBED_MODEL;
    if (!embedModel) return null;
    const res = await fetch("/api/ollama/api/embed", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({ model: embedModel, input: claims }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      throw new Error(`Ollama embedding error (${embedModel}): ${data?.error || `HTTP ${res.status}`}`);
    }
    embeddings = Array.isArray(data.embeddings) ? data.embeddings : [];
  } else {
    const res = await fetch("/api/openai/v1/embeddings", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({ model: "text-embedding-3-small", input: claims }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      throw new Error(`Embedding API error: ${data?.error?.message || `HTTP ${res.status}`}`);
    }
    embeddings = data.data
      .sort((a, b) => a.index - b.index)
      .map((d) => d.embedding);
  }

  if (embeddings.length < 2) return null;

  function cosineSim(a, b) {
    let dot = 0, magA = 0, magB = 0;
    for (let k = 0; k < a.length; k++) { dot += a[k] * b[k]; magA += a[k] * a[k]; magB += b[k] * b[k]; }
    return magA && magB ? dot / (Math.sqrt(magA) * Math.sqrt(magB)) : 0;
  }

  let total = 0, pairs = 0;
  for (let i = 0; i < embeddings.length; i++) {
    for (let j = i + 1; j < embeddings.length; j++) {
      total += cosineSim(embeddings[i], embeddings[j]);
      pairs++;
    }
  }
  return pairs > 0 ? total / pairs : null;
}
