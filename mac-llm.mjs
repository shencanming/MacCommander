import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_CONFIG_FILE = 'llm-providers.json';
const MAX_BATCH_ITEMS = 10;
const MAX_BATCH_CONCURRENCY = 2;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_MIN_INTERVAL_MS = 350;
const MAX_FILES_PER_CALL = 20;
const MAX_TOTAL_INPUT_BYTES = 512 * 1024; // 512 KiB local file read budget
const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 60 * 1000; // 5 min cooldown after quota/429 error
const QUOTA_ERROR_RE = /quota|rate[_\s-]*limit|too many requests|exhausted|insufficient|credit|balance|overloaded|capacity|model.*unavailable|额度|限流|用完|不足|超限|频次/i;

function classifyFallbackError(status, message, err) {
  if (status === 401) return {fallback: false, quotaLike: false};
  if (status === 429 || status === 402) return {fallback: true, quotaLike: true};
  if (status >= 500 && status <= 599) return {fallback: true, quotaLike: false};
  if (QUOTA_ERROR_RE.test(String(message || ''))) return {fallback: true, quotaLike: true};
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError' || /timeout|aborted|fetch failed/i.test(String(err.message || '')))) {
    return {fallback: true, quotaLike: false};
  }
  return {fallback: false, quotaLike: false};
}

function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) throw Error('Provider baseUrl is empty.');
  const u = new URL(s);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Error(`Unsupported provider protocol: ${u.protocol}`);
  }
  return s;
}

export function createMacLlmService({dataDir, resolveExistingPath}) {
  const configPath = path.join(dataDir, DEFAULT_CONFIG_FILE);
  const cooldownUntil = new Map(); // key: `${provider}:${model}` -> epoch ms
  const providerQueues = new Map(); // key: provider -> { active, lastStartAt, rrOrder, buckets }

  const acquireSlot = async (providerName, maxConcurrency, minIntervalMs, clientId = 'default') => {
    const cap = Math.max(1, Math.min(Number(maxConcurrency) || DEFAULT_MAX_CONCURRENCY, 4));
    const gap = Math.max(0, Number(minIntervalMs) || 0);
    const bucketKey = typeof clientId === 'string' && clientId ? clientId : 'default';
    let st = providerQueues.get(providerName);
    if (!st) {
      st = {active: 0, lastStartAt: 0, rrOrder: [], buckets: new Map()};
      providerQueues.set(providerName, st);
    }
    if (st.active >= cap) {
      await new Promise(resolve => {
        let q = st.buckets.get(bucketKey);
        if (!q) {
          q = [];
          st.buckets.set(bucketKey, q);
        }
        q.push(resolve);
        if (!st.rrOrder.includes(bucketKey)) st.rrOrder.push(bucketKey);
      });
    }
    st.active++;
    if (gap > 0) {
      const wait = st.lastStartAt + gap - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
    }
    st.lastStartAt = Date.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      st.active = Math.max(0, st.active - 1);
      while (st.rrOrder.length > 0) {
        const nextKey = st.rrOrder.shift();
        const q = st.buckets.get(nextKey);
        if (!q || q.length === 0) {
          st.buckets.delete(nextKey);
          continue;
        }
        const next = q.shift();
        if (q.length > 0) st.rrOrder.push(nextKey);
        else st.buckets.delete(nextKey);
        if (next) {
          next();
          break;
        }
      }
    };
  };

  const getActiveCooldowns = (providerName) => {
    const now = Date.now();
    const out = {};
    for (const [k, until] of cooldownUntil.entries()) {
      if (until <= now) {
        cooldownUntil.delete(k);
        continue;
      }
      if (!providerName || k.startsWith(`${providerName}:`)) {
        const modelId = k.slice(k.indexOf(':') + 1);
        out[modelId] = Math.ceil((until - now) / 1000);
      }
    }
    return out;
  };

  const loadProvidersConfig = async () => {
    let raw;
    try {
      raw = await fs.readFile(configPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw Error(`LLM config not found: ${configPath}. Create it with your provider baseUrl, apiKey, and defaultModel.`);
      }
      throw err;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.providers || typeof parsed.providers !== 'object') {
      throw Error(`Invalid LLM config format in ${configPath}.`);
    }
    return parsed;
  };

  const resolveProvider = async (providerName) => {
    const cfg = await loadProvidersConfig();
    const name = (typeof providerName === 'string' && providerName.trim())
      ? providerName.trim()
      : (typeof cfg.defaultProvider === 'string' && cfg.defaultProvider.trim())
        ? cfg.defaultProvider.trim()
        : Object.keys(cfg.providers)[0];
    const prov = name ? cfg.providers[name] : null;
    if (!prov || typeof prov !== 'object') {
      throw Error(`Unknown LLM provider "${String(name)}". Available: ${Object.keys(cfg.providers).join(', ')}`);
    }
    const baseUrl = normalizeBaseUrl(prov.baseUrl);
    const apiKeyEnv = typeof prov.apiKeyEnv === 'string' && prov.apiKeyEnv.trim() ? prov.apiKeyEnv.trim() : '';
    const apiKey = (typeof prov.apiKey === 'string' && prov.apiKey.trim())
      ? prov.apiKey.trim()
      : (apiKeyEnv && process.env[apiKeyEnv] ? String(process.env[apiKeyEnv]).trim() : '');
    const defaultModel = typeof prov.defaultModel === 'string' ? prov.defaultModel.trim() : '';
    const fallbackModels = Array.isArray(prov.fallbackModels)
      ? prov.fallbackModels.map(m => String(m || '').trim()).filter(Boolean)
      : [];
    const tiers = prov.tiers && typeof prov.tiers === 'object' ? prov.tiers : {};
    const quotaCooldownMs = Number.isInteger(prov.quotaCooldownMs) && prov.quotaCooldownMs >= 1000
      ? prov.quotaCooldownMs
      : DEFAULT_QUOTA_COOLDOWN_MS;
    const maxConcurrency = Number.isInteger(prov.maxConcurrency) && prov.maxConcurrency >= 1
      ? Math.min(prov.maxConcurrency, 4)
      : DEFAULT_MAX_CONCURRENCY;
    const minIntervalMs = Number.isInteger(prov.minIntervalMs) && prov.minIntervalMs >= 0
      ? Math.min(prov.minIntervalMs, 10000)
      : DEFAULT_MIN_INTERVAL_MS;
    const timeoutMs = Number.isInteger(prov.timeoutMs) && prov.timeoutMs >= 1000 ? prov.timeoutMs : 60000;
    return {name, baseUrl, apiKey, defaultModel, fallbackModels, tiers, quotaCooldownMs, maxConcurrency, minIntervalMs, timeoutMs, extraHeaders: prov.headers && typeof prov.headers === 'object' ? prov.headers : {}};
  };

  const buildHeaders = (prov, includeJson = false) => {
    const headers = {...prov.extraHeaders};
    if (includeJson) headers['Content-Type'] = 'application/json';
    if (prov.apiKey) headers['Authorization'] = `Bearer ${prov.apiKey}`;
    return headers;
  };

  const listModels = async ({provider, timeoutMs}) => {
    const prov = await resolveProvider(provider);
    const ms = Number.isInteger(timeoutMs) && timeoutMs >= 1000 ? Math.min(timeoutMs, 120000) : Math.min(prov.timeoutMs, 15000);
    const url = `${prov.baseUrl}/models`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: buildHeaders(prov, false),
      signal: AbortSignal.timeout(ms)
    });
    const text = await resp.text();
    let body;
    try { body = JSON.parse(text); } catch { body = {raw: text.slice(0, 1000)}; }
    if (!resp.ok) {
      const msg = body?.error?.message || body?.message || text.slice(0, 400);
      const hint = resp.status === 401 || resp.status === 403
        ? ` (Check apiKey in ${configPath})`
        : '';
      throw Error(`HTTP ${resp.status} from ${url}: ${msg}${hint}`);
    }
    const models = Array.isArray(body?.data)
      ? body.data.map(m => ({id: m?.id || String(m), owned_by: m?.owned_by || undefined}))
      : body;
    return {
      provider: prov.name,
      baseUrl: prov.baseUrl,
      defaultModel: prov.defaultModel || null,
      fallbackModels: prov.fallbackModels,
      tiers: prov.tiers,
      maxConcurrency: prov.maxConcurrency,
      minIntervalMs: prov.minIntervalMs,
      cooldownSeconds: getActiveCooldowns(prov.name),
      count: Array.isArray(models) ? models.length : null,
      models
    };
  };

  const callSingleModel = async ({prov, chosenModel, messages, temperature, maxTokens, jsonMode, ms, clientId}) => {
    const payload = {model: chosenModel, messages, stream: false};
    if (typeof temperature === 'number' && Number.isFinite(temperature)) payload.temperature = temperature;
    if (Number.isInteger(maxTokens) && maxTokens > 0) payload.max_tokens = Math.min(maxTokens, 32768);
    if (jsonMode === true) payload.response_format = {type: 'json_object'};

    const url = `${prov.baseUrl}/chat/completions`;
    const release = await acquireSlot(prov.name, prov.maxConcurrency, prov.minIntervalMs, clientId);
    const started = Date.now();
    let resp;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: buildHeaders(prov, true),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(ms)
      });
    } catch (err) {
      release();
      const cls = classifyFallbackError(0, err?.message, err);
      const wrapped = Error(`Network/timeout error on model "${chosenModel}" (${url}): ${err?.message || String(err)}`);
      wrapped.fallback = cls.fallback;
      wrapped.quotaLike = cls.quotaLike;
      throw wrapped;
    }
    let text;
    try {
      text = await resp.text();
    } finally {
      release();
    }
    let body;
    try { body = JSON.parse(text); } catch { body = null; }
    if (!resp.ok) {
      const msg = body?.error?.message || body?.message || text.slice(0, 500);
      const hint = resp.status === 401
        ? ` (Check apiKey in ${configPath})`
        : '';
      const cls = classifyFallbackError(resp.status, msg, null);
      const wrapped = Error(`HTTP ${resp.status} on model "${chosenModel}" from ${url}: ${msg}${hint}`);
      wrapped.fallback = cls.fallback;
      wrapped.quotaLike = cls.quotaLike;
      throw wrapped;
    }
    const choice = body?.choices?.[0];
    const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    const reasoning = typeof choice?.message?.reasoning_content === 'string' ? choice.message.reasoning_content : undefined;
    const finishReason = choice?.finish_reason || null;
    return {
      provider: prov.name,
      model: body?.model || chosenModel,
      elapsedMs: Date.now() - started,
      finishReason,
      ...(finishReason === 'length' ? {truncatedOutput: true} : {}),
      usage: body?.usage || null,
      content,
      ...(reasoning ? {reasoningPreview: reasoning.slice(0, 800)} : {})
    };
  };

  const chatCompletion = async ({provider, model, tier, system, prompt, temperature, maxTokens, jsonMode = false, noFallback = false, timeoutMs, clientId}) => {
    if (typeof prompt !== 'string' || !prompt.trim()) throw Error('prompt is required.');
    const prov = await resolveProvider(provider);
    const tierKey = typeof tier === 'string' && tier.trim() && tier.trim() !== 'auto' ? tier.trim() : '';
    const tierList = tierKey && Array.isArray(prov.tiers?.[tierKey])
      ? prov.tiers[tierKey].map(m => String(m || '').trim()).filter(Boolean)
      : [];
    const explicitModel = typeof model === 'string' && model.trim() ? model.trim() : '';
    const primaryModel = explicitModel || tierList[0] || prov.defaultModel;
    if (!primaryModel) throw Error(`model is required (or set defaultModel for provider "${prov.name}" in ${configPath}).`);
    const ms = Number.isInteger(timeoutMs) && timeoutMs >= 1000 ? Math.min(timeoutMs, 300000) : prov.timeoutMs;
    const messages = [];
    if (typeof system === 'string' && system.trim()) {
      messages.push({role: 'system', content: system.trim()});
    }
    messages.push({role: 'user', content: prompt});

    const rawChain = noFallback === true
      ? [primaryModel]
      : Array.from(new Set([primaryModel, ...tierList, ...(prov.fallbackModels || [])]));

    const now = Date.now();
    const skippedCooldown = [];
    const readyChain = [];
    for (const m of rawChain) {
      const key = `${prov.name}:${m}`;
      const until = cooldownUntil.get(key) || 0;
      if (until > now) {
        skippedCooldown.push(m);
      } else {
        if (until) cooldownUntil.delete(key);
        readyChain.push(m);
      }
    }
    // If every model in the chain is cooling down, probe them in order as a last-resort recovery.
    const tryOrder = readyChain.length > 0 ? readyChain : rawChain;
    const failures = [];

    for (let idx = 0; idx < tryOrder.length; idx++) {
      const m = tryOrder[idx];
      try {
        const res = await callSingleModel({prov, chosenModel: m, messages, temperature, maxTokens, jsonMode, ms, clientId});
        cooldownUntil.delete(`${prov.name}:${m}`);
        const usedFallback = m !== primaryModel || skippedCooldown.length > 0;
        return {
          ...res,
          ...(usedFallback ? {
            fallbackUsed: true,
            requestedModel: primaryModel,
            attemptedModels: [...failures.map(f => f.model), m],
            ...(skippedCooldown.length ? {skippedCooldownModels: skippedCooldown} : {})
          } : {})
        };
      } catch (err) {
        failures.push({model: m, error: err?.message || String(err)});
        if (err?.quotaLike) {
          cooldownUntil.set(`${prov.name}:${m}`, Date.now() + prov.quotaCooldownMs);
        }
        const canContinue = err?.fallback === true && idx + 1 < tryOrder.length;
        if (!canContinue) {
          if (failures.length === 1) throw err;
          throw Error(`All fallback models failed (${failures.map(f => `${f.model}: ${f.error}`).join(' | ')})`);
        }
      }
    }
    throw Error(`All fallback models failed for provider "${prov.name}".`);
  };

  const readLocalFilesBundle = async (paths, maxTotalBytes = MAX_TOTAL_INPUT_BYTES) => {
    if (!Array.isArray(paths) || paths.length === 0) throw Error('paths array is required.');
    const list = paths.slice(0, MAX_FILES_PER_CALL);
    const budget = Number.isInteger(maxTotalBytes) && maxTotalBytes >= 1024
      ? Math.min(maxTotalBytes, MAX_TOTAL_INPUT_BYTES)
      : MAX_TOTAL_INPUT_BYTES;
    let usedBytes = 0;
    const filesMeta = [];
    const chunks = [];
    for (const rawPath of list) {
      if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
      const resolved = await resolveExistingPath(rawPath);
      const st = await fs.stat(resolved);
      if (!st.isFile()) {
        filesMeta.push({path: resolved, skipped: 'not_a_file'});
        continue;
      }
      const remaining = budget - usedBytes;
      if (remaining <= 0) {
        filesMeta.push({path: resolved, sizeBytes: st.size, skipped: 'budget_exceeded'});
        continue;
      }
      const buf = await fs.readFile(resolved);
      const truncated = buf.length > remaining;
      const slice = truncated ? buf.subarray(0, remaining) : buf;
      usedBytes += slice.length;
      filesMeta.push({path: resolved, sizeBytes: buf.length, includedBytes: slice.length, truncated});
      chunks.push(`===== FILE: ${resolved} (${slice.length}/${buf.length} bytes${truncated ? ', TRUNCATED' : ''}) =====\n${slice.toString('utf8')}`);
    }
    if (chunks.length === 0) throw Error('No readable files found in paths.');
    return {bundleText: chunks.join('\n\n'), totalBytesIncluded: usedBytes, filesMeta};
  };

  const summarizeFiles = async ({paths, instruction, focus, provider, model, tier = 'fast', maxBytes, maxTokens = 4096, temperature = 0.2, timeoutMs, clientId}) => {
    const {bundleText, totalBytesIncluded, filesMeta} = await readLocalFilesBundle(paths, maxBytes);
    const rawTask = (typeof instruction === 'string' && instruction.trim())
      ? instruction.trim()
      : (typeof focus === 'string' && focus.trim() ? focus.trim() : '');
    const task = rawTask
      || 'Summarize the key structure, logic, errors, and actionable details concisely in Chinese with exact file paths and line/symbol references.';
    const perFileBudget = Math.max(120, Math.floor(1800 / Math.max(1, filesMeta.length)));
    const system = `You are a concise technical analyst offloading heavy local file/log reading for a primary coding agent. Keep output compact, factual, structured, and high-signal (target <=${perFileBudget} words per file across ${filesMeta.length} file(s); prefer compact tables/bullets, never quote long excerpts, never invent file paths or values not present in the input).`;
    const prompt = `Task:\n${task}\n\nLocal files content:\n${bundleText}`;
    const res = await chatCompletion({provider, model, tier, system, prompt, temperature, maxTokens, timeoutMs, clientId});
    return {
      ...res,
      offloadedBytes: totalBytesIncluded,
      files: filesMeta
    };
  };

  const reviewFiles = async ({paths, diff, focus, instruction, provider, model, tier = 'deep', maxBytes, maxTokens = 4096, temperature = 0.2, timeoutMs, clientId}) => {
    const parts = [];
    let filesMeta = [];
    let offloadedBytes = 0;
    if (Array.isArray(paths) && paths.length > 0) {
      const b = await readLocalFilesBundle(paths, maxBytes);
      parts.push(b.bundleText);
      filesMeta = b.filesMeta;
      offloadedBytes += b.totalBytesIncluded;
    }
    if (typeof diff === 'string' && diff.trim()) {
      const trimmedDiff = diff.slice(0, 128 * 1024);
      parts.push(`===== DIFF =====\n${trimmedDiff}`);
      offloadedBytes += Buffer.byteLength(trimmedDiff, 'utf8');
    }
    if (parts.length === 0) throw Error('review requires paths or diff.');
    const rawFocus = (typeof focus === 'string' && focus.trim())
      ? focus.trim()
      : (typeof instruction === 'string' && instruction.trim() ? instruction.trim() : '');
    const focusText = rawFocus
      || 'Find real bugs, security issues, edge cases, and unnecessary complexity. Prioritize high-signal findings with concrete fixes.';
    const system = 'You are an independent senior code reviewer giving a concise, high-signal second opinion. Report only verified defects, risks, and concrete fixes—skip nitpicks.';
    const prompt = `Review focus:\n${focusText}\n\nCode / Diff:\n${parts.join('\n\n')}`;
    const res = await chatCompletion({provider, model, tier, system, prompt, temperature, maxTokens, timeoutMs, clientId});
    return {
      ...res,
      offloadedBytes,
      files: filesMeta
    };
  };

  const runBatch = async ({items, provider, model, tier = 'fast', system, temperature = 0.2, maxTokens = 1500, timeoutMs, clientId}) => {
    if (!Array.isArray(items) || items.length === 0) throw Error('items array is required for batch.');
    const list = items.slice(0, MAX_BATCH_ITEMS);
    const results = new Array(list.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < list.length) {
        const idx = cursor++;
        const item = list[idx];
        const itemPrompt = typeof item === 'string' ? item : item?.prompt;
        const itemId = typeof item === 'object' && item?.id ? String(item.id) : String(idx + 1);
        try {
          const r = await chatCompletion({
            provider: (typeof item === 'object' && item?.provider) || provider,
            model: (typeof item === 'object' && item?.model) || model,
            tier: (typeof item === 'object' && item?.tier) || tier,
            system: (typeof item === 'object' && item?.system) || system,
            prompt: itemPrompt,
            temperature,
            maxTokens,
            timeoutMs,
            clientId
          });
          results[idx] = {id: itemId, ok: true, model: r.model, elapsedMs: r.elapsedMs, usage: r.usage, content: r.content};
        } catch (err) {
          results[idx] = {id: itemId, ok: false, error: err?.message || String(err)};
        }
      }
    };
    const concurrency = Math.min(MAX_BATCH_CONCURRENCY, list.length);
    await Promise.all(Array.from({length: concurrency}, () => worker()));
    const succeeded = results.filter(r => r?.ok).length;
    return {total: results.length, succeeded, failed: results.length - succeeded, results};
  };

  const execute = async (args = {}, context = {}) => {
    const action = typeof args.action === 'string' ? args.action : '';
    const clientId = (typeof context?.clientId === 'string' && context.clientId) || (typeof args.chatSessionId === 'string' && args.chatSessionId) || 'default';
    if (action === 'models') return listModels(args);
    if (action === 'ask') return chatCompletion({...args, clientId});
    if (action === 'summarize_files') return summarizeFiles({...args, clientId});
    if (action === 'review') return reviewFiles({...args, clientId});
    if (action === 'batch') return runBatch({...args, clientId});
    throw Error('Unsupported mac_llm action. Use: models, ask, summarize_files, review, batch.');
  };

  return {execute, configPath};
}
