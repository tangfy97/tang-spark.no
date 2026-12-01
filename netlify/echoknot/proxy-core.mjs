import { createPublicKey, verify as verifySignature } from "node:crypto";

// Shipped app builds treat any error message containing "429", "rate limit", "quota" or
// "too many requests" as a quota error and pause AI on the device. Every "try again later"
// response from this proxy uses BUSY_MESSAGE, which avoids those words.
export const BUSY_MESSAGE = "AI is busy right now. Try again in a minute.";

const MAX_BODY_BYTES = 32 * 1024;
const MAX_PROMPT_CHARS = 12000;
const UPSTREAM_TIMEOUT_MS = 50_000;
const DEFAULT_DAILY_LIMIT = 5000;
const DEFAULT_QWEN_ENDPOINT =
  "https://ws-55tuc4alo2zjtslm.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions";

const APP_CHECK_JWKS_URL = "https://firebaseappcheck.googleapis.com/v1/jwks";
const JWKS_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_FIREBASE_PROJECT_NUMBER = "768996677236";
const DEFAULT_APP_CHECK_APP_IDS = "1:768996677236:ios:3493ee26ac4428705d6321";

export const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

const errorResponse = (status, type, message) => json(status, { error: { type, message } });

export const busyResponse = () => errorResponse(503, "busy", BUSY_MESSAGE);

const configuredValue = (env, ...keys) => {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
};

const validatedHTTPURL = (raw) => {
  try {
    const url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol) || !url.host) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
};

export const resolveQwenEndpoint = (env) => {
  const fullOverride = configuredValue(env, "QWEN_CHAT_COMPLETIONS_URL");
  if (fullOverride) return validatedHTTPURL(fullOverride);

  const baseURL = configuredValue(env, "QWEN_BASE_URL");
  if (!baseURL) return DEFAULT_QWEN_ENDPOINT;

  const normalizedBase = baseURL.endsWith("/") ? baseURL.slice(0, -1) : baseURL;
  const endpoint = normalizedBase.endsWith("/chat/completions")
    ? normalizedBase
    : `${normalizedBase}/chat/completions`;
  return validatedHTTPURL(endpoint);
};

export const validateRequestBody = (body) => {
  if (!body || typeof body !== "object") {
    return { ok: false, status: 400, message: "Request body must be a JSON object." };
  }
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return { ok: false, status: 400, message: "Missing prompt." };
  if (prompt.length > MAX_PROMPT_CHARS) {
    return { ok: false, status: 413, message: "Prompt is too large." };
  }
  const jsonMode = body.jsonMode === true;
  const rawTemperature = typeof body.temperature === "number" ? body.temperature : 0.4;
  const temperature = Math.min(1.0, Math.max(0, rawTemperature));
  return { ok: true, prompt, jsonMode, temperature };
};

// ── App Check ────────────────────────────────────────────────────────────────

const jwksCache = { keys: null, fetchedAtMs: 0 };

export const resetJwksCacheForTests = () => {
  jwksCache.keys = null;
  jwksCache.fetchedAtMs = 0;
};

const decodeSegment = (segment) => JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));

const loadJwks = async (fetchImpl, nowMs, { force = false } = {}) => {
  if (!force && jwksCache.keys && nowMs - jwksCache.fetchedAtMs < JWKS_MAX_AGE_MS) {
    return jwksCache.keys;
  }
  const response = await fetchImpl(APP_CHECK_JWKS_URL);
  if (!response.ok) throw new Error(`JWKS fetch failed (${response.status})`);
  const body = await response.json();
  if (!Array.isArray(body?.keys)) throw new Error("JWKS response has no keys");
  jwksCache.keys = body.keys;
  jwksCache.fetchedAtMs = nowMs;
  return body.keys;
};

/**
 * Verifies a Firebase App Check token (RS256 JWT) without the Admin SDK.
 * https://firebase.google.com/docs/app-check/custom-resource-backend
 */
export const verifyAppCheckToken = async (token, { projectNumber, appIds, fetchImpl, nowMs }) => {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return { ok: false, reason: "malformed" };

  let header;
  let payload;
  try {
    header = decodeSegment(parts[0]);
    payload = decodeSegment(parts[1]);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (header.alg !== "RS256" || header.typ !== "JWT" || !header.kid) {
    return { ok: false, reason: "bad_header" };
  }

  let keys = await loadJwks(fetchImpl, nowMs);
  let jwk = keys.find((key) => key.kid === header.kid);
  if (!jwk) {
    keys = await loadJwks(fetchImpl, nowMs, { force: true });
    jwk = keys.find((key) => key.kid === header.kid);
  }
  if (!jwk) return { ok: false, reason: "unknown_key" };

  const signatureValid = verifySignature(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(parts[2], "base64url"),
  );
  if (!signatureValid) return { ok: false, reason: "bad_signature" };

  if (payload.iss !== `https://firebaseappcheck.googleapis.com/${projectNumber}`) {
    return { ok: false, reason: "bad_issuer" };
  }
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(`projects/${projectNumber}`)) return { ok: false, reason: "bad_audience" };
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) {
    return { ok: false, reason: "expired" };
  }
  if (appIds.length > 0 && !appIds.includes(payload.sub)) return { ok: false, reason: "unknown_app" };

  return { ok: true, appId: payload.sub };
};

// ── Daily breaker ────────────────────────────────────────────────────────────

/**
 * Adds one to today's call count with compare-and-swap writes.
 * Returns the new count, or null when the write kept losing to concurrent writers.
 */
export const incrementDailyCount = async (store, key, attempts = 5) => {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const existing = await store.getWithMetadata(key, { type: "json", consistency: "strong" });
    if (!existing) {
      const created = await store.setJSON(key, { count: 1 }, { onlyIfNew: true });
      if (created.modified) return 1;
      continue;
    }
    const next = (Number(existing.data?.count) || 0) + 1;
    const updated = await store.setJSON(key, { count: next }, { onlyIfMatch: existing.etag });
    if (updated.modified) return next;
  }
  return null;
};

// ── Handler ──────────────────────────────────────────────────────────────────

/**
 * @param {object} deps
 * @param {Record<string, string | undefined>} deps.env
 * @param {typeof fetch} deps.fetchImpl
 * @param {() => Promise<object>} deps.getCounterStore  Netlify Blobs store (strong consistency)
 * @param {() => number} [deps.now]
 * @param {(event: string, detail?: object) => void} [deps.log]
 */
export const createHandler = ({ env, fetchImpl, getCounterStore, now = Date.now, log = () => {} }) => {
  const appCheckMode = (configuredValue(env, "ECHOKNOT_APPCHECK_MODE") ?? "monitor").toLowerCase();
  const projectNumber = configuredValue(env, "ECHOKNOT_FIREBASE_PROJECT_NUMBER") ?? DEFAULT_FIREBASE_PROJECT_NUMBER;
  const appIds = (configuredValue(env, "ECHOKNOT_APPCHECK_APP_IDS") ?? DEFAULT_APP_CHECK_APP_IDS)
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const parsedLimit = Number.parseInt(configuredValue(env, "ECHOKNOT_AI_DAILY_LIMIT") ?? "", 10);
  const dailyLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : DEFAULT_DAILY_LIMIT;

  return async (req) => {
    if (req.method !== "POST") return errorResponse(405, "method_not_allowed", "Use POST.");

    const declaredLength = Number(req.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_BODY_BYTES) return errorResponse(413, "invalid_request", "Request is too large.");

    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody) > MAX_BODY_BYTES) {
      return errorResponse(413, "invalid_request", "Request is too large.");
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return errorResponse(400, "invalid_json", "Request body must be valid JSON.");
    }

    const request = validateRequestBody(body);
    if (!request.ok) return errorResponse(request.status, "invalid_request", request.message);

    const nowMs = now();

    if (appCheckMode !== "off") {
      const token = req.headers.get("x-firebase-appcheck");
      let result;
      try {
        result = token
          ? await verifyAppCheckToken(token, { projectNumber, appIds, fetchImpl, nowMs })
          : { ok: false, reason: "missing" };
      } catch (error) {
        result = { ok: false, reason: "verify_error" };
        log("appcheck_verify_error", { message: error instanceof Error ? error.message : String(error) });
      }
      if (!result.ok) {
        log("appcheck_rejected", { reason: result.reason, mode: appCheckMode });
        if (appCheckMode === "enforce") {
          return errorResponse(401, "unauthorized", "This app version can no longer use AI. Update Echoknot.");
        }
      }
    }

    try {
      const store = await getCounterStore();
      const dayKey = `calls-${new Date(nowMs).toISOString().slice(0, 10)}`;
      const count = await incrementDailyCount(store, dayKey);
      if (count === null) {
        log("breaker_contention");
        return busyResponse();
      }
      if (count > dailyLimit) {
        log("breaker_open", { count, dailyLimit });
        return busyResponse();
      }
    } catch (error) {
      // Counter storage being down should not take the app's AI down with it.
      log("breaker_store_error", { message: error instanceof Error ? error.message : String(error) });
    }

    const apiKey = configuredValue(env, "QWEN_API_KEY", "DASHSCOPE_API_KEY");
    const endpoint = resolveQwenEndpoint(env);
    if (!apiKey || !endpoint) {
      log("misconfigured", { hasKey: Boolean(apiKey), hasEndpoint: Boolean(endpoint) });
      return errorResponse(500, "misconfigured", "AI is unavailable right now. Try again later.");
    }

    let upstream;
    try {
      upstream = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: configuredValue(env, "QWEN_MODEL") ?? "qwen3.5-plus",
          messages: [{ role: "user", content: request.prompt }],
          temperature: request.temperature,
          response_format: request.jsonMode ? { type: "json_object" } : undefined,
          enable_thinking: false,
        }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (error) {
      log("upstream_fetch_failed", { message: error instanceof Error ? error.message : String(error) });
      return errorResponse(502, "upstream", "AI is unavailable right now. Try again later.");
    }

    const text = await upstream.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }

    if (!upstream.ok) {
      log("upstream_error", { status: upstream.status, type: payload?.error?.type ?? payload?.code });
      if (upstream.status === 429) return busyResponse();
      return errorResponse(502, "upstream", "AI is unavailable right now. Try again later.");
    }

    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      log("upstream_unexpected_shape", { status: upstream.status });
      return errorResponse(502, "upstream", "AI returned an unexpected response. Try again.");
    }

    // Only what the app reads: choices[0].message.content.
    return json(200, { choices: [{ message: { content } }] });
  };
};
