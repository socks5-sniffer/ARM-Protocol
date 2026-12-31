// SPDX-License-Identifier: Apache-2.0
/// <reference types="vitest" />
import fs from "fs";
import path from "path";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { sealTrace } from "./scripts/trace-io.mjs";

// Dev-mode trace auto-save middleware — mirrors POST /api/save-trace in server.js
// so local `npm run dev` sessions automatically persist run traces to trace/.
// Registered after devProxyAuth so ARM_DEV_PROXY_TOKEN gates it when set.
function devSaveTrace() {
  const traceDir = path.resolve(process.cwd(), "trace");
  const MAX_BODY_BYTES = 10 * 1024 * 1024;
  return {
    name: "arm-dev-save-trace",
    configureServer(server) {
      server.middlewares.use("/api/save-trace", (req, res, next) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "Method not allowed." }));
          return;
        }
        const chunks = [];
        let total = 0;
        let tooLarge = false;
        req.on("data", (chunk) => {
          total += chunk.length;
          if (total > MAX_BODY_BYTES) {
            tooLarge = true;
            res.statusCode = 413;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "Payload too large" }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          if (tooLarge) return;
          let body = {};
          try {
            const raw = Buffer.concat(chunks).toString("utf8");
            body = raw ? JSON.parse(raw) : {};
          } catch {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "Invalid JSON body" }));
            return;
          }
          const { filename, trace } = body ?? {};
          if (typeof filename !== "string" || !filename || !trace || typeof trace !== "object" || Array.isArray(trace)) {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "Missing filename or trace" }));
            return;
          }
          const safe = path.basename(String(filename)).replace(/[^a-zA-Z0-9\-_.]/g, "_");
          if (!safe.endsWith(".json")) {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "filename must end in .json" }));
            return;
          }
          if (!fs.existsSync(traceDir)) fs.mkdirSync(traceDir, { recursive: true });
          const dest = path.join(traceDir, safe);
          try {
            fs.writeFileSync(dest, JSON.stringify(sealTrace(trace), null, 2), { encoding: "utf8", flag: "wx" });
            console.log(`[ARM] trace saved → trace/${safe}`);
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: true, saved: `trace/${safe}` }));
          } catch (err) {
            if (err.code === "EEXIST") {
              res.statusCode = 409;
              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify({ error: "A trace with this filename already exists." }));
              return;
            }
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "Failed to write trace file" }));
          }
        });
        req.on("error", () => next());
      });
    },
  };
}

// Dev-proxy auth guard. The dev proxy below injects the operator's provider keys
// into every /api/* request. Left open, anyone who can reach the dev server — or a
// malicious page performing DNS rebinding against it (allowedHosts is permissive to
// support Dev Spaces) — can drain those keys (denial-of-wallet). When ARM_DEV_PROXY_TOKEN
// is set, this middleware requires it as `x-arm-token` (or `Authorization: Bearer`)
// before any /api/* request is proxied. It runs BEFORE the proxy, so rejected
// requests never reach the provider with a key attached. Unset ⇒ open, as before,
// so a plain local `npm run dev` on loopback keeps working with zero config.
function devProxyAuth(token) {
  return {
    name: "arm-dev-proxy-auth",
    configureServer(server) {
      if (!token) {
        // Loopback binding is the safe default (`npm run dev`); a non-loopback
        // bind (`npm run dev:host` / --host) with no token exposes the keyed
        // proxy to every LAN client — Vite's host check never applies to
        // IP-address Hosts, so allowedHosts cannot mitigate this. Warn loudly.
        const host = server.config.server.host;
        const exposed = host === true || (typeof host === "string" && !["localhost", "127.0.0.1", "::1"].includes(host));
        if (exposed) {
          console.warn(
            "\n[ARM] WARNING: dev server is bound to a non-loopback interface with no " +
              "ARM_DEV_PROXY_TOKEN set. Any client that can reach this machine can spend " +
              "the configured provider API keys through the /api/* dev proxy. Set " +
              "ARM_DEV_PROXY_TOKEN, or use `npm run dev` (loopback) instead.\n"
          );
        }
        return;
      }
      server.middlewares.use((req, res, next) => {
        if (!req.url || !req.url.startsWith("/api/")) return next();
        // Node can surface repeated headers as string[]; normalize to the first
        // value so an array never reaches the string comparison / Bearer regex.
        const first = (v) => (Array.isArray(v) ? v[0] : v);
        const header = first(req.headers["x-arm-token"]);
        const bearer = /^Bearer\s+(.+)$/i.exec(first(req.headers["authorization"]) || "");
        const provided = (typeof header === "string" && header) || (bearer && bearer[1].trim()) || "";
        if (provided !== token) {
          res.statusCode = 401;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "Unauthorized: missing or invalid dev proxy token." }));
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  // Keys read from non-VITE-prefixed env vars — never bundled into browser code.
  const anthropicKey = env.ANTHROPIC_API_KEY || env.VITE_ANTHROPIC_API_KEY;
  const geminiKey    = env.GOOGLE_API_KEY    || env.GEMINI_API_KEY    || env.VITE_GEMINI_API_KEY;
  const openaiKey    = env.OPENAI_API_KEY    || env.VITE_OPENAI_API_KEY;
  const ollamaBaseUrl = (env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").trim();
  const devProxyToken = env.ARM_DEV_PROXY_TOKEN || "";

  // Host allowlist for the dev server. VITE_ALLOWED_HOSTS=all disables Vite's
  // host check entirely, which is what enables DNS-rebinding against the
  // key-injecting proxy — so it is no longer the default. Default: Vite's own
  // safe behavior (loopback + a single configured host). Dev Spaces (dynamic
  // hostnames) sets VITE_ALLOWED_HOSTS to a comma-separated list, or the
  // literal "all" to opt back into wide-open behavior. Pair "all" with
  // ARM_DEV_PROXY_TOKEN so the proxy is still gated. Vite's API takes
  // `string[] | true` — "all" maps to `true` (the string "all" is not a valid
  // value and would be treated as a literal hostname).
  const allowedHostsEnv = (env.VITE_ALLOWED_HOSTS || "").trim();
  const allowedHostsList = allowedHostsEnv.split(",").map((h) => h.trim()).filter(Boolean);
  const allowedHosts =
    allowedHostsEnv.toLowerCase() === "all"
      ? true
      : allowedHostsList.length
        ? allowedHostsList
        : undefined; // unset, or a degenerate value like "," → Vite default

  return {
    plugins: [react(), devProxyAuth(devProxyToken), devSaveTrace()],
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.js'],
      globals: true,
    },
    server: {
      ...(allowedHosts ? { allowedHosts } : {}),
      proxy: {
        // Local Ollama runtime — no API key needed; forwards /api/ollama/* → OLLAMA_BASE_URL/*
        "/api/ollama": {
          target: ollamaBaseUrl,
          changeOrigin: true,
          rewrite: (p) => p.replace(/^\/api\/ollama/, ""),
        },
        // Google Gemini — key injected into query string server-side, never sent to browser
        "/api/gemini": {
          target: "https://generativelanguage.googleapis.com",
          changeOrigin: true,
          rewrite: (path) => {
            const stripped = path.replace(/^\/api\/gemini/, "");
            const sep = stripped.includes("?") ? "&" : "?";
            return geminiKey ? `${stripped}${sep}key=${geminiKey}` : stripped;
          },
        },
        // Anthropic — key injected as header, never sent to browser
        "/api/anthropic": {
          target: "https://api.anthropic.com",
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/anthropic/, ""),
          headers: {
            ...(anthropicKey ? { "x-api-key": anthropicKey } : {}),
            "anthropic-version": "2023-06-01",
            "anthropic-dangerous-direct-browser-access": "true",
          },
        },
        // OpenAI — key injected as header, never sent to browser
        "/api/openai": {
          target: "https://api.openai.com",
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/openai/, ""),
          headers: {
            ...(openaiKey ? { Authorization: `Bearer ${openaiKey}` } : {}),
          },
        },
      },
    },
  };
});
