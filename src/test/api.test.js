// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, vi, afterEach } from 'vitest';
import { callProvider, listOllamaModels, computeEmbeddingCosine } from '../api.js';

describe('Ollama local transport', () => {
  it('rejects unsupported providers before sending a prompt', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(() => callProvider('gemni', 'sys', 'usr', 100)).toThrow(/Unsupported provider/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('lists installed Ollama models sorted by name', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [
          { name: 'qwen3.5:9b', size: 6600000000, details: { family: 'qwen3', parameter_size: '9B' } },
          { name: 'gemma2:latest', size: 5400000000, details: { family: 'gemma2', parameter_size: '9B' } },
        ],
      }),
    }));

    const res = await listOllamaModels();
    expect(res.ok).toBe(true);
    expect(res.models.map((m) => m.name)).toEqual(['gemma2:latest', 'qwen3.5:9b']);
    expect(res.models[0].family).toBe('gemma2');
  });

  it('returns offline status gracefully when Ollama is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    const res = await listOllamaModels();
    expect(res.ok).toBe(false);
    expect(res.models).toEqual([]);
    expect(res.error).toContain('ECONNREFUSED');
  });

  it('calls /api/ollama/api/chat with format:json, num_ctx, and modelOverride', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        message: { content: '{"claim":"yes","verdict":"yes","confidence":0.8}' },
        done_reason: 'stop',
        prompt_eval_count: 120,
        eval_count: 45,
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await callProvider('ollama', 'sys prompt', 'user msg', 3000, null, 'phi4:latest');
    expect(fetchMock).toHaveBeenCalledWith('/api/ollama/api/chat', expect.objectContaining({ method: 'POST' }));
    const sentBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sentBody.model).toBe('phi4:latest');
    expect(sentBody.format).toBe('json');
    expect(sentBody.stream).toBe(false);
    expect(sentBody.options.num_predict).toBe(3000);
    expect(sentBody.options.num_ctx).toBeGreaterThanOrEqual(8192);
    expect(sentBody).not.toHaveProperty('think');

    expect(out.provider).toBe('ollama');
    expect(out.model).toBe('phi4:latest');
    expect(out.stopReason).toBe('stop');
    expect(out.usage).toEqual({ input_tokens: 120, output_tokens: 45 });
  });

  it('passes think:false when explicitly disabled via providerOptions', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        message: { content: '{"claim":"yes","verdict":"yes","confidence":0.8}' },
        done_reason: 'stop',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await callProvider('ollama', 'sys', 'usr', 3000, null, 'granite4.2:8b', { think: false });
    const sentBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sentBody.think).toBe(false);
  });

  it('normalizes Ollama done_reason "length" to provider-neutral "max_tokens"', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        message: { content: '{"claim":"cut off' },
        done_reason: 'length',
        prompt_eval_count: 100,
        eval_count: 5000,
      }),
    }));

    const out = await callProvider('ollama', 'sys', 'usr', 5000, null, 'llama3.1:8b');
    expect(out.stopReason).toBe('max_tokens');
  });

  it('computes cosine similarity via Ollama /api/embed when configured', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        embeddings: [
          [1, 0, 0],
          [1, 0, 0],
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const sim = await computeEmbeddingCosine(['claim A', 'claim B'], {
      provider: 'ollama',
      model: 'nomic-embed-text',
    });
    expect(sim).toBeCloseTo(1.0, 5);
    expect(fetchMock).toHaveBeenCalledWith('/api/ollama/api/embed', expect.anything());
  });

  it('returns null without network call when Ollama embedding model is empty', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const sim = await computeEmbeddingCosine(['claim A', 'claim B'], { provider: 'ollama', model: '' });
    expect(sim).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
