import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createByokRuntime, desktopCredentialClient } from "../../../packages/harness-llm/src/byok-runtime.mjs";
import { ByokTransport, byokJson } from "../../../packages/harness-llm/src/byok-transport.ts";
import { readHostOfficeCliProvider } from "./hosted-model.mjs";

const official = { id: "official", name: "OfficeDex", provider: "OfficeDex", detail: "Included with your plan" };
const configured = "[stored credential]";
const maxSettings = 1024 * 1024;
const proxyProtocols = ["http:", "https:", "socks5:", "socks5h:"];
const providerTypes = ["openai", "custom", "anthropic", "deepseek", "azure"];
const defaults = {
  version: 1, defaults: { documentType: "pptx", enableImages: true, enableWebSearch: false, imageQuality: "premium" },
  workspaceDir: null, outputDir: null, onboardingCompletedAt: null,
  proxy: { enabled: false, url: "http://127.0.0.1:7890" },
  imageWatermark: { showWatermark: true, preferenceSource: "system" },
  waiting2048Enabled: false, usageAnalyticsEnabled: true,
};

const error = (status, message) => Object.assign(new Error(message), { status });
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const absoluteDirectory = value => typeof value === "string" && isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value);

function checkedText(value, label, max = 2048) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw error(400, `Invalid ${label}`);
  }
  return value.trim();
}

function checkedUrl(value, protocols, label) {
  const string = checkedText(value, label);
  let url;
  try { url = new URL(string); } catch { throw error(400, `Invalid ${label}`); }
  if (!protocols.includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw error(400, `Invalid ${label}`);
  }
  return url;
}

function profileOf(input, previous, fromPreferences = false) {
  if (!isObject(input)) throw error(400, "Expected a model configuration");
  const baseUrl = checkedUrl(input.baseUrl, ["http:", "https:"], "provider endpoint").href.replace(/\/+$/, "");
  const enteredType = checkedText(input.type ?? input.provider, "provider type", 32).toLowerCase();
  // Settings' legacy form labels every saved endpoint "custom".
  const sameEndpoint = previous?.baseUrl === baseUrl;
  const type = fromPreferences && enteredType === "custom" && sameEndpoint ? previous.type : enteredType;
  if (!providerTypes.includes(type)) throw error(400, "Unsupported provider type");
  const model = checkedText(input.model ?? input.modelId, "model ID", 256);
  const name = input.name === undefined ? model : checkedText(input.name, "model name", 256);
  const protocol = type === "anthropic" || type === "deepseek" ? type :
    input.protocol ?? (sameEndpoint && previous?.type === type ? previous.protocol : "chat");
  if (!["chat", "responses", "anthropic", "deepseek"].includes(protocol) ||
      (["anthropic", "deepseek"].includes(protocol) && protocol !== type)) {
    throw error(400, "Unsupported provider protocol");
  }
  return { type, baseUrl, model, name, protocol };
}

function providerProtocol(input, previous) {
  if (input.protocol === undefined) return previous?.protocol ?? "chat";
  if (!["chat", "responses", "anthropic"].includes(input.protocol)) throw error(400, "Unsupported provider protocol");
  return input.protocol;
}

function credentialId({ type, baseUrl, id, credentialType = type }) {
  // Keep the pre-catalog endpoint identity for the migrated slot only.
  const scope = id && id !== "custom" ? `${id}\n` : "";
  return createHash("sha256").update(`${scope}${credentialType}\n${baseUrl}`).digest("hex");
}

function modelKey(profile, model = profile.model) {
  return createHash("sha256").update(`${credentialId(profile)}\n${model}`).digest("hex");
}

function modelIds(values) {
  if (!Array.isArray(values) || !values.length || values.length > 4096) throw error(400, "Invalid model list");
  return [...new Set(values.map(id => checkedText(id, "model ID", 256)))];
}

function defaultId(state) {
  return state.selectedModelId === "custom" && state.llmProvider ? modelKey(state.llmProvider) : state.selectedModelId;
}

function profiles(state) {
  return state.llmProvider ? [state.llmProvider, ...state.providers] : state.providers;
}

function selected(state, id = defaultId(state)) {
  if (id === "official") return null;
  for (const p of profiles(state)) {
    const model = p.models.find(value => modelKey(p, value) === id);
    if (model) return { ...p, model };
  }
  throw error(409, "Model unavailable. Select another model.");
}

function catalog(state) {
  return [{ ...official, providerId: "official", defaultId: defaultId(state) }, ...profiles(state).flatMap(p =>
    p.models.map(model => ({
      id: modelKey(p, model), providerId: p.id, provider: p.name, name: model,
      custom: true, detail: p.baseUrl, type: p.type, protocol: p.protocol === "deepseek" ? "chat" : p.protocol,
    })))];
}

function modelOf(profile) {
  return { id: "custom", name: profile.name, provider: profile.type, detail: profile.baseUrl, custom: true };
}

function preferencesOf(base, patch, strict) {
  const result = { ...base };
  const types = {
    updateChannel: value => value === "stable" || value === "beta",
    workspaceDir: value => value === null || absoluteDirectory(value),
    outputDir: value => types.workspaceDir(value),
    onboardingCompletedAt: value => value === null || (typeof value === "string" && !Number.isNaN(Date.parse(value))),
    waiting2048Enabled: value => typeof value === "boolean",
    usageAnalyticsEnabled: value => typeof value === "boolean",
  };
  function accept(key, valid, value) {
    if (valid) result[key] = value;
    else if (strict) throw error(400, `Invalid ${key}`);
  }
  for (const [key, validate] of Object.entries(types)) {
    if (Object.hasOwn(patch, key)) accept(key, validate(patch[key]), patch[key]);
  }
  if (Object.hasOwn(patch, "defaults")) {
    const value = patch.defaults;
    const selected = { ...result.defaults };
    const valid = {
      documentType: item => ["docx", "xlsx", "pptx", "report", "img", "gif"].includes(item),
      enableImages: item => typeof item === "boolean",
      enableWebSearch: item => typeof item === "boolean",
      imageQuality: item => ["standard", "premium"].includes(item),
    };
    if (!isObject(value) && strict) throw error(400, "Invalid defaults");
    for (const [key, validate] of Object.entries(valid)) {
      if (!isObject(value) || !Object.hasOwn(value, key)) continue;
      if (validate(value[key])) selected[key] = value[key];
      else if (strict) throw error(400, `Invalid default ${key}`);
    }
    result.defaults = selected;
  }
  if (Object.hasOwn(patch, "imageWatermark")) {
    const value = patch.imageWatermark;
    accept("imageWatermark", isObject(value) && typeof value.showWatermark === "boolean" &&
      ["system", "user"].includes(value.preferenceSource), {
      showWatermark: value?.showWatermark, preferenceSource: value?.preferenceSource,
    });
  }
  if (Object.hasOwn(patch, "proxy")) {
    try {
      const value = patch.proxy;
      if (value === null) result.proxy = null;
      else {
        if (!isObject(value) || typeof value.enabled !== "boolean" || typeof value.url !== "string") {
          throw error(400, "Invalid proxy settings");
        }
        const url = value.url.trim();
        if (url || value.enabled) {
          const endpoint = checkedUrl(url, proxyProtocols, "proxy URL");
          if (endpoint.pathname && endpoint.pathname !== "/") throw error(400, "Invalid proxy URL");
        }
        result.proxy = { enabled: value.enabled, url };
      }
    } catch (cause) {
      if (strict) throw cause;
      // Preserve the user's proxy requirement even if a legacy URL needs repair.
      if (patch.proxy?.enabled === true) result.proxy = { enabled: true, url: "" };
    }
  }
  return result;
}

function settingsOf(source, llmProvider) {
  return {
    ...preferencesOf(defaults, source, false), providers: [],
    llmProvider: llmProvider && { ...llmProvider, id: "custom", models: [llmProvider.model] },
    selectedModelId: llmProvider && source.selectedModelId !== "official" ? "custom" : "official",
  };
}

function storedProfile(input) {
  const profile = profileOf(input);
  if (providerTypes.includes(input.credentialType)) profile.credentialType = input.credentialType;
  return profile;
}

function storedSettings(source) {
  const candidate = source.llmProvider;
  const state = settingsOf(source, candidate && candidate.type !== "official" ? storedProfile(candidate) : null);
  if (state.llmProvider && candidate.models) state.llmProvider.models = modelIds(candidate.models);
  if (source.providers) state.providers = source.providers.map(p => {
    if (!/^[a-f0-9-]{36}$/.test(p.id)) throw error(500, "Invalid provider identity");
    return { ...storedProfile(p), id: p.id, models: modelIds(p.models) };
  });
  if (/^[a-f0-9]{64}$/.test(source.selectedModelId)) state.selectedModelId = source.selectedModelId;
  return state;
}

function legacyPreferences(source) {
  const patch = { ...source };
  const { proxy, imageWatermark } = source;
  // The 1.x store treats outputDir as a fallback for workspaceDir.
  patch.workspaceDir = [source.workspaceDir, source.outputDir]
    .map(value => typeof value === "string" ? value.trim() : null).find(absoluteDirectory) ?? null;
  delete patch.outputDir;
  if (typeof source.onboardingCompletedAt === "string") {
    patch.onboardingCompletedAt = source.onboardingCompletedAt.trim() || null;
  }
  if (isObject(proxy)) patch.proxy = { enabled: proxy.enabled ?? false, url: proxy.url ?? "" };
  if (isObject(imageWatermark)) {
    const preferenceSource = imageWatermark.preferenceSource;
    patch.imageWatermark = {
      showWatermark: imageWatermark.showWatermark ?? defaults.imageWatermark.showWatermark,
      preferenceSource: typeof preferenceSource === "string" && preferenceSource.trim().toLowerCase() === "user" ?
        "user" : "system",
    };
  }
  return patch;
}

async function readSettings(path) {
  try {
    const entry = await lstat(path).catch(cause => { if (cause.code !== "ENOENT") throw cause; });
    if (!entry) return;
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > maxSettings) throw new Error();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > maxSettings || info.dev !== entry.dev || info.ino !== entry.ino) {
        throw new Error();
      }
      const data = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < data.length) {
        const { bytesRead } = await file.read(data, length, data.length - length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== info.size) throw new Error();
      const settings = JSON.parse(data.toString("utf8", 0, length));
      if (!isObject(settings)) throw new Error();
      return settings;
    } finally { await file.close(); }
  } catch {
    throw error(500, "Unable to read provider settings");
  }
}

export function createProviderSettings(userData, {
  channel = process, credentials, readHostedProvider = readHostOfficeCliProvider, probeProvider, checkHosted,
} = {}) {
  if (typeof userData !== "string" || !isAbsolute(userData)) throw new Error("Expected an absolute user data directory");
  const vault = credentials ?? desktopCredentialClient(channel);
  const routing = new AsyncLocalStorage();
  const health = new Map();
  let current;
  let queued = Promise.resolve();
  function serialize(action) {
    const job = queued.then(action);
    queued = job.then(() => {}, () => {});
    return job;
  }

  async function directory(create) {
    if (create) await mkdir(userData, { recursive: true, mode: 0o700 });
    const root = await realpath(userData);
    const versioned = join(root, "v2");
    if (create) await mkdir(versioned, { recursive: true, mode: 0o700 });
    const info = await lstat(versioned).catch(cause => { if (cause.code !== "ENOENT") throw cause; });
    if (info && !info.isDirectory()) throw error(500, "Invalid settings directory");
    return { root, versioned };
  }

  async function persist(next) {
    // The legacy slot has an implicit identity and a single model by default.
    const stored = { ...next };
    if (!next.providers.length) delete stored.providers;
    if (next.llmProvider) {
      const { id, models, ...profile } = next.llmProvider;
      stored.llmProvider = models.length === 1 ? profile : { ...profile, models };
    }
    const data = `${JSON.stringify(stored, null, 2)}\n`;
    if (Buffer.byteLength(data) > maxSettings) throw error(400, "Provider settings exceed the storage limit");
    const { versioned } = await directory(true);
    const staging = join(versioned, `.settings-${randomUUID()}.tmp`);
    const file = await open(staging, "wx", 0o600);
    try {
      try {
        await file.writeFile(data);
        await file.sync();
      } finally { await file.close(); }
      await rename(staging, join(versioned, "settings.json"));
      current = next;
    } finally { await rm(staging, { force: true }).catch(() => {}); }
  }

  async function applyLegacy(source) {
    const candidate = source.llmProvider;
    let profile = null;
    if (candidate != null && candidate.type !== "official") {
      if (!isObject(candidate)) throw error(400, "Expected a model configuration");
      const { type, baseUrl, model, apiKey } = candidate;
      if ([baseUrl, model, apiKey].some(value => value != null && value !== "")) {
        profile = profileOf({ type: type ?? "openai", baseUrl, model });
        if (typeof apiKey === "string" && apiKey.trim() && apiKey.trim() !== configured) {
          const key = checkedText(apiKey, "provider key", 16_384);
          if (Buffer.byteLength(key) > 16_384) throw error(400, "Invalid provider key");
          const id = credentialId(profile);
          try {
            const record = await vault.get(id);
            // A previous attempt may have stored the key before saving settings.
            // Any nonzero revision, including a deletion, belongs to the vault.
            if (record.revision === 0 && !record.value) await vault.set(id, key, 0);
          } catch {
            throw error(503, "Unable to import the legacy provider credential");
          }
        }
      }
    }
    await persist(settingsOf(legacyPreferences(source), profile));
  }

  function importLegacy(source) {
    return serialize(async () => {
      if (source == null) return false;
      if (!isObject(source)) throw error(400, "Expected legacy settings");
      const { versioned } = await directory(true);
      const stored = await readSettings(join(versioned, "settings.json"));
      if (stored) {
        current = storedSettings(stored);
        return false;
      }
      await applyLegacy(source);
      return true;
    });
  }

  async function load() {
    if (current) return current;
    const { root, versioned } = await directory(true);
    const stored = await readSettings(join(versioned, "settings.json"));
    const legacy = stored ? undefined : await readSettings(join(root, "settings.json"));
    if (legacy) await applyLegacy(legacy);
    else current = storedSettings(stored ?? {});
    return current;
  }

  function snapshot(state) {
    const { selectedModelId, llmProvider, providers, ...settings } = state;
    const profile = catalog(state).some(m => m.id === defaultId(state)) ? selected(state) : null;
    return { ...settings, defaultWorkspaceDir: join(userData, "workspace"),
      llmProvider: profile ? {
        type: profile.type, baseUrl: profile.baseUrl, model: profile.model, apiKey: configured,
      } : null,
    };
  }

  async function saveProvider(state, patch, input, fromPreferences, multi = false) {
    const previous = multi ? profiles(state).find(p => p.id === input.id) : state.llmProvider;
    if (multi && input.id !== undefined && !previous) throw error(404, "Unknown provider");
    const models = multi ? modelIds(input.models) : undefined;
    const protocol = multi ? providerProtocol(input, previous) : undefined;
    const type = protocol === "anthropic" ? "anthropic" :
      previous?.type === "anthropic" || (previous?.type === "deepseek" && protocol === "responses") ? "custom" :
      previous?.type ?? "custom";
    const profile = profileOf(multi ? {
      model: models[0], type, name: checkedText(input.name, "provider name", 128),
      baseUrl: input.baseUrl, protocol,
    } : input, previous, fromPreferences);
    // Same endpoint, different wire format: preserve both vault and session identities.
    if (multi && previous?.baseUrl === profile.baseUrl) {
      const originalType = previous.credentialType ?? previous.type;
      if (originalType !== profile.type) profile.credentialType = originalType;
    }
    profile.id = previous?.id ?? (multi ? randomUUID() : "custom");
    profile.models = models ?? [profile.model];
    if (multi) {
      new ByokTransport(profile.baseUrl);
      if ([official, ...profiles(state)].some(p => p.id !== profile.id && p.name.toLowerCase() === profile.name.toLowerCase())) {
        throw error(409, "Duplicate provider name");
      }
    }
    const id = credentialId(profile);
    const existing = await vault.get(id);
    const key = input.apiKey === undefined || input.apiKey === "" || input.apiKey === configured ? undefined :
      checkedText(input.apiKey, "provider key", 16_384);
    if (!key && (!existing.value || (multi && previous?.baseUrl !== profile.baseUrl))) throw error(400, "Enter the API key for this provider endpoint");
    const next = { ...patch, selectedModelId: multi ? defaultId(state) : "custom" };
    if (profile.id === "custom") next.llmProvider = profile;
    else next.providers = previous ? state.providers.map(p => p.id === profile.id ? profile : p) : [...state.providers, profile];
    if (!key || key === existing.value) await persist(next);
    else {
      const saved = await vault.set(id, key, existing.revision);
      try { await persist(next); }
      catch (cause) {
        if (existing.value) await vault.set(id, existing.value, saved.revision);
        else await vault.delete(id, saved.revision);
        throw cause;
      }
    }
    health.delete(profile.id);
    if (multi && previous && credentialId(previous) !== id) {
      const oldId = credentialId(previous);
      const old = await vault.get(oldId);
      if (old.value) await vault.delete(oldId, old.revision);
    }
    return multi ? { id: profile.id } : modelOf(profile);
  }

  async function removeProvider(state, patch = state, providerId) {
    const profile = providerId ? profiles(state).find(p => p.id === providerId) : state.llmProvider;
    if (providerId && !profile) throw error(404, "Unknown provider");
    if (!profile) {
      await persist({ ...patch, llmProvider: null, selectedModelId: "official" });
      return;
    }
    const id = credentialId(profile);
    const existing = await vault.get(id);
    const deleted = existing.value ? await vault.delete(id, existing.revision) : undefined;
    const next = { ...patch, selectedModelId: providerId ? defaultId(state) : "official" };
    if (profile.id === "custom") next.llmProvider = null;
    else next.providers = state.providers.filter(p => p.id !== providerId);
    try { await persist(next); health.delete(profile.id); }
    catch (cause) {
      if (deleted) await vault.set(id, existing.value, deleted.revision);
      throw cause;
    }
  }

  async function selectProvider(state, configPath, forGeneration, modelId) {
    const proxyUrl = state.proxy?.enabled ? state.proxy.url : undefined;
    if (state.proxy?.enabled && !proxyUrl) throw error(422, "The enabled proxy needs a valid URL in Settings.");
    const profile = selected(state, modelId);
    if (!profile) {
      try {
        const provider = configPath ? await readHostedProvider(configPath) : { mode: "hosted" };
        return { provider, proxyUrl };
      } catch {
        throw error(503, "Unable to read the existing Hosted credential");
      }
    }
    if (forGeneration && profile.protocol === "anthropic") {
      throw error(422, "OfficeCLI generation requires Hosted or an OpenAI-compatible provider. Your Anthropic selection is available for chat and editing.");
    }
    if (forGeneration && profile.type === "azure") {
      throw error(422, "OfficeCLI generation requires Hosted or an OpenAI-compatible provider. Azure generation is not supported.");
    }
    const { value: apiKey } = await vault.get(credentialId(profile));
    if (!apiKey) throw error(409, "The selected provider's key is unavailable. Update its settings and try again.");
    return { provider: { mode: "byok", provider: profile.type, protocol: profile.protocol,
      baseUrl: profile.baseUrl, model: profile.model, apiKey }, proxyUrl };
  }

  async function complete(request, hostedComplete) {
    request.signal?.throwIfAborted();
    const state = await serialize(load);
    request.signal?.throwIfAborted();
    const profile = selected(state, routing.getStore());
    // Both existing completion transports can send directly. Enforce the proxy
    // requirement before invoking either transport or resolving its credential.
    if (state.proxy?.enabled) {
      throw error(422, `The configured proxy is unsupported for ${profile?.type ?? "Hosted"} chat and editing.`);
    }
    if (!profile) return hostedComplete(request);
    if (profile.type === "azure") throw error(422, "Azure chat and editing require a native Azure transport.");
    return createByokRuntime(profile, { get: () => vault.get(credentialId(profile)) }).complete(request);
  }

  async function discover(state, input) {
    if (state.proxy?.enabled) throw error(422, "Unsupported proxy");
    const previous = profiles(state).find(p => p.id === input.id);
    const protocol = providerProtocol(input, previous);
    const baseUrl = checkedUrl(input.baseUrl ?? previous?.baseUrl, ["https:", "http:"], "provider endpoint").href.replace(/\/+$/, "");
    new ByokTransport(baseUrl);
    const key = input.apiKey ? checkedText(input.apiKey, "provider key", 16_384) :
      previous?.baseUrl === baseUrl ? (await vault.get(credentialId(previous))).value : undefined;
    if (!key) throw error(400, "Missing provider key");
    const signal = AbortSignal.timeout(12_000);
    const headers = protocol === "anthropic" ? { "x-api-key": key, "anthropic-version": "2023-06-01" } :
      previous?.type === "azure" ? { "api-key": key } : { Authorization: `Bearer ${key}` };
    const prefix = protocol === "anthropic" && new URL(baseUrl).pathname === "/" ? "/v1" : "";
    const response = await fetch(`${baseUrl}${prefix}/models`, { headers, signal, redirect: "error", credentials: "omit" });
    if (!response.ok) {
      await response.body?.cancel();
      throw error(response.status, "Provider list unavailable");
    }
    const data = await byokJson(response, signal);
    if (!Array.isArray(data?.data)) throw error(502, "Invalid model list");
    const ids = data.data.map(m => m?.id).filter(id => typeof id === "string" && id.trim() && !id.includes(key));
    return ids.length ? modelIds(ids) : [];
  }

  async function checkConnection({ id, force }) {
    const state = await serialize(load);
    if (id !== "official" && !profiles(state).some(p => p.id === id)) throw error(404, "Unknown provider");
    const cached = health.get(id);
    if (cached && (!cached.done || (!force && Date.now() - cached.done < 300_000))) return cached.job;
    const entry = {};
    entry.job = (async () => {
      try {
        if (state.proxy?.enabled) throw error(422, "Unsupported proxy");
        if (id === "official") {
          if (!checkHosted) throw error(503, "Unavailable");
          await checkHosted({ signal: AbortSignal.timeout(12_000) });
        } else await discover(state, { id });
        return { ok: true, checkedAt: Date.now() };
      } catch (cause) {
        return { ok: false, checkedAt: Date.now(), status: cause.status ?? 0,
          reason: cause.name === "TimeoutError" ? "timeout" : state.proxy?.enabled ? "proxy" :
            [404, 405, 501].includes(cause.status) ? "unsupported" : undefined };
      }
    })().finally(() => { entry.done = Date.now(); });
    health.set(id, entry);
    return entry.job;
  }

  async function probe(target) {
    const start = Date.now();
    const probeType = target === "confirmed-paid-official" ? "officialPaid" : "http";
    const state = await serialize(load);
    const profile = probeType === "http" ? selected(state) : null;
    const url = profile?.baseUrl ?? "";
    try {
      const signal = AbortSignal.timeout(12_000);
      if (probeProvider) {
        const selection = await serialize(() => selectProvider(profile ? state : { ...state, selectedModelId: "official" }));
        await probeProvider({ ...selection, target, signal });
      } else if (profile && profile.type !== "azure" && !state.proxy?.enabled) {
        await createByokRuntime(profile, { get: () => vault.get(credentialId(profile)) }).complete({
          requestId: randomUUID(), messages: [{ role: "user", content: "Reply with OK only." }], stream: false, signal,
        });
      } else {
        return { ok: false, httpStatus: 0, latencyMs: Date.now() - start, url, probeType, unavailable: true };
      }
      return { ok: true, httpStatus: 200, latencyMs: Date.now() - start, url, probeType };
    } catch (cause) {
      return { ok: false, httpStatus: Number.isInteger(cause.status) ? cause.status : 0,
        latencyMs: Date.now() - start, url, probeType, error: "The provider test failed. Check the endpoint, model, and credential." };
    }
  }

  return {
    close() { if (!credentials) vault.close(); },
    complete,
    importLegacy,
    withModel: (id, run) => routing.run(id, run),
    resolveModelId: id => serialize(async () => {
      const state = await load();
      selected(state, id);
      return id ?? defaultId(state);
    }),
    resolveProvider: ({ configPath, modelId = routing.getStore() } = {}) => serialize(async () => selectProvider(await load(), configPath, false, modelId)),
    resolveGeneration: ({ configPath, modelId = routing.getStore() } = {}) => serialize(async () => selectProvider(await load(), configPath, true, modelId)),
    async route({ method, pathname, body }) {
      if (!["/v1/settings", "/v1/models", "/v1/models/selection", "/v1/models/test"].includes(pathname) &&
          !/^\/v1\/models\/[^/]+$/.test(pathname)) return;
      if (pathname === "/v1/models/test" && method === "POST") {
        if (!["configured", "confirmed-paid-official"].includes(body?.target)) throw error(400, "Invalid provider test target");
        return { status: 200, body: await probe(body.target) };
      }
      if (method === "POST" && pathname === "/v1/models/discover") {
        try { return { status: 200, body: await discover(await serialize(load), body) }; }
        catch (cause) { throw error(cause.status ?? 502, "Unable to fetch provider models"); }
      }
      if (method === "POST" && pathname === "/v1/models/check") {
        return { status: 200, body: await checkConnection(body ?? {}) };
      }
      return serialize(async () => {
        const state = await load();
        if (pathname === "/v1/models/catalog" && method === "GET") return { status: 200, body: catalog(state) };
        if (pathname === "/v1/models/provider" && method === "PUT" && isObject(body)) {
          return { status: 200, body: await saveProvider(state, state, body, false, true) };
        }
        if (pathname === "/v1/models/provider" && method === "DELETE" && body?.id) {
          await removeProvider(state, state, body.id);
          return { status: 204 };
        }
        if (pathname === "/v1/settings") {
          if (method === "PATCH") {
            if (!isObject(body)) throw error(400, "Expected settings");
            const next = preferencesOf(state, body, true);
            if (Object.hasOwn(body, "proxy")) health.clear();
            if (!Object.hasOwn(body, "llmProvider")) await persist(next);
            else if (body.llmProvider === null) await removeProvider(state, next);
            else await saveProvider(state, next, body.llmProvider, true);
          } else if (method !== "GET") throw error(405, "Method not allowed");
          return { status: 200, body: snapshot(current) };
        }
        if (pathname === "/v1/models" && method === "GET") {
          return { status: 200, body: [official, ...(state.llmProvider ? [modelOf(state.llmProvider)] : [])] };
        }
        if (pathname === "/v1/models" && method === "PUT") {
          if (body?.id !== undefined && (body.id !== "custom" || !state.llmProvider)) throw error(404, "Unknown custom model");
          return { status: 200, body: await saveProvider(state, state, body, false) };
        }
        if (pathname === "/v1/models/selection" && method === "PUT") {
          const id = body?.id;
          if (!(id === "custom" && state.llmProvider) && !catalog(state).some(m => m.id === id)) throw error(404, "Unknown model");
          await persist({ ...state, selectedModelId: id });
          return { status: 204 };
        }
        if (pathname === "/v1/models/custom" && method === "DELETE") {
          await removeProvider(state);
          return { status: 204 };
        }
        if (method === "DELETE") throw error(404, "Unknown custom model");
        throw error(405, "Method not allowed");
      });
    },
  };
}
