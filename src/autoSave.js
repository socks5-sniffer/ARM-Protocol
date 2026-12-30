// SPDX-License-Identifier: Apache-2.0
// Auto-save helpers — called at run completion to write traces to trace/

function shortModelTag(model) {
  if (typeof model !== "string" || !model.trim()) return "local";
  // Strip namespace prefix (e.g. "ibm/granite3.3:8b" → "granite3.3:8b") and ":latest"
  const tail = model.trim().split("/").pop().replace(/:latest$/i, "");
  return tail.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/-+/g, "-").slice(0, 28) || "local";
}

export function buildFilename({ version, questionId, providers, models, roleInjection, silentAgent, status }) {
  const providerSet = [providers?.alpha, providers?.beta, providers?.gamma].map((p) => (typeof p === "string" ? p : ""));
  const first = providerSet[0];
  const allSame = Boolean(first) && providerSet.every((p) => p === first);
  const hasOllamaModels = Boolean(models) && providerSet.includes("ollama");

  let configId;
  if (hasOllamaModels) {
    const slots = ["alpha", "beta", "gamma"];
    const tags = slots.map((slot, idx) =>
      providerSet[idx] === "ollama"
        ? shortModelTag(models?.[slot])
        : (providerSet[idx] ? providerSet[idx][0].toUpperCase() : "?")
    );
    if (allSame && first === "ollama") {
      const sameModel = tags[0] && tags.every((t) => t === tags[0]);
      configId = sameModel ? `allOllama-${tags[0]}` : `local-${tags.join("_")}`;
    } else {
      configId = tags.join("-");
    }
  } else {
    configId = allSame
      ? `all${first.charAt(0).toUpperCase() + first.slice(1)}`
      : providerSet.map((p) => (p ? p[0].toUpperCase() : "?")).join("");
  }

  const roles = roleInjection ? "roles" : "noroles";
  const silent = silentAgent && silentAgent !== "gamma" ? `-${silentAgent}Silent` : "";
  const suffix = status && status !== "done" ? `-${status}` : "";
  const ts = Date.now();
  return `arm-v${version}-q${questionId}-${configId}-${roles}${silent}${suffix}-${ts}.json`;
}

export async function saveTrace(data, filename, accessToken) {
  try {
    const resp = await fetch("/api/save-trace", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-arm-token": accessToken || "",
      },
      body: JSON.stringify({ filename, trace: data }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      console.warn("[ARM] auto-save failed:", err.error || resp.status);
      return false;
    }
    return true;
  } catch (err) {
    console.warn("[ARM] auto-save error:", err instanceof Error ? err.message : String(err));
    return false;
  }
}
