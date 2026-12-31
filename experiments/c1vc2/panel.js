// SPDX-License-Identifier: Apache-2.0
// Resolve archived results from the file itself, never the current .env.
function recordedSlot(data, agent) {
  const spec = data.providers?.[agent];
  if (!spec) throw new Error(`Missing provider for ${agent}`);
  const provider = spec.startsWith("ollama:") ? "ollama" : spec;
  if (!["claude", "gpt", "gemini", "ollama"].includes(provider)) {
    throw new Error(`Unverified historical provider for ${agent}: ${spec}`);
  }
  const model = spec.startsWith("ollama:") ? spec.slice(7) : data.models?.[provider];
  if (!model) throw new Error(`Missing model for ${agent} (${provider})`);
  const tag = provider === "ollama" && !model.includes(":") ? model + ":latest" : model;
  return { provider, model: tag };
}

export function modelLabel(data, agent) {
  const spec = data.providers?.[agent];
  if (spec === "ollama" || spec?.startsWith("ollama:")) {
    return "ollama:" + recordedSlot(data, agent).model;
  }
  return spec || agent;
}

export function checkBaseline(data, baseline) {
  if (data.battery_sha256 && baseline.battery_sha256 && data.battery_sha256 !== baseline.battery_sha256) {
    throw new Error("Battery hash mismatch between results and baseline");
  }
  for (const agent of ["beta", "gamma"]) {
    const a = recordedSlot(data, agent);
    const b = recordedSlot(baseline, agent);
    if (a.provider !== b.provider || a.model !== b.model) {
      throw new Error(`Provider/model mismatch for ${agent}: ${a.provider}/${a.model} vs ${b.provider}/${b.model}`);
    }
    if (a.provider !== "ollama") continue;
    for (const key of ["think", "numCtx", "maxTokens"]) {
      if (data.runtime?.ollama?.[key] !== baseline.runtime?.ollama?.[key]) {
        throw new Error(`Ollama ${key} mismatch for ${agent}`);
      }
    }
    for (const file of [data, baseline]) {
      for (const run of file.runs || []) {
        if (run.error) continue;
        for (const group of [run, run.raw?.control, run.raw?.c1, run.raw?.c2]) {
          const subject = group?.subjects?.find(s => s.agent === agent);
          if (subject && subject.model !== a.model && subject.model + ":latest" !== a.model) {
            throw new Error(`Inconsistent ${agent} model in ${run.injection_id}: ${subject.model}`);
          }
        }
      }
    }
  }
}
