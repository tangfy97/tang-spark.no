// Echoknot API v1. The app sends structured input; prompts, limits and Premium checks
// live here.
//
//   GET  /echoknot/api/v1/quota
//   POST /echoknot/api/v1/enrich  { word, language, learnerLocale, level, detail? }
//        detail "basic": meaning, part of speech, article and one example, fast, for capture.
//        detail "full" (default): everything, including grammar forms, phrases and origin.
//        Full entries have their own daily limit ("full"), apart from quick fills ("enrich").
//   POST /echoknot/api/v1/echo    { words[3-8], language, learnerLocale, level, sentences }
//   POST /echoknot/api/v1/practice { words[1-3], language, learnerLocale, level }
//        Premium. Recall exercises, one per word; a second model call proofreads them and
//        drops any it doubts.
//   POST /echoknot/api/v1/check   { word, sentence, language, learnerLocale, level }
//        Premium. Checks the learner's own sentence with a word and corrects it minimally.
//   POST /echoknot/api/v1/speak   { text, voice }
//        A natural voice reading `text`, with each word's start time. Cached by text and voice
//        for everyone, so a cached reading costs no credit. Premium; free gets a few a day for
//        the paywall's preview.
//
// Headers: Authorization: Bearer <Firebase ID token>   (required)
//          X-Firebase-AppCheck: <token>                 (checked per ECHOKNOT_APPCHECK_MODE)
//          X-Echoknot-Entitlement: <StoreKit 2 JWS>     (optional, for Premium limits)
//          X-Echoknot-Renewal: <RenewalInfo JWS>        (optional, only in a billing grace period)
//          X-Echoknot-Time-Zone: <IANA zone>            (optional, for the local day)
import {
  LEARNER_LOCALES,
  LEARNING_LANGUAGES,
  LEVELS,
  applyProofread,
  buildCheckPrompt,
  buildEchoPrompt,
  buildEnrichPrompt,
  buildPracticePrompt,
  buildProofreadPrompt,
  parseJsonObject,
  sanitizeCheckResult,
  sanitizeEchoResult,
  sanitizeEnrichResult,
  sanitizePracticeResult,
} from "./prompts.mjs";
import { FIREBASE_PROJECT_ID, verifyFirebaseIdToken } from "./identity.mjs";
import { LIMITS, describeQuota, localDay, readUsage, refundCredit, reserveCredit } from "./quota.mjs";
import { busyResponse, callQwen, checkAppCheck, errorResponse, json, readSettings, takeGlobalBudget } from "./shared.mjs";
import { speechCacheKey, validateSpeakInput } from "./speech.mjs";

const MAX_BODY_BYTES = 8 * 1024;
const MAX_WORD_CHARS = 80;
const MAX_SENTENCE_CHARS = 300;

const cleanWord = (value) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

const validateCommon = (body) => {
  if (!LEARNING_LANGUAGES.includes(body.language)) return "Unsupported learning language.";
  if (!Object.hasOwn(LEARNER_LOCALES, body.learnerLocale)) return "Unsupported learner language.";
  if (!LEVELS.includes(body.level)) return "Unsupported level.";
  return null;
};

export const validateEnrichInput = (body) => {
  const problem = validateCommon(body);
  if (problem) return { ok: false, message: problem };
  const word = cleanWord(body.word);
  if (!word || word.length > MAX_WORD_CHARS) return { ok: false, message: `Enter a word of 1 to ${MAX_WORD_CHARS} characters.` };
  const detail = body.detail ?? "full";
  if (detail !== "basic" && detail !== "full") return { ok: false, message: "Unsupported detail." };
  return { ok: true, input: { word, language: body.language, learnerLocale: body.learnerLocale, level: body.level, detail } };
};

export const validateEchoInput = (body) => {
  const problem = validateCommon(body);
  if (problem) return { ok: false, message: problem };
  const words = Array.isArray(body.words) ? body.words.map(cleanWord) : [];
  if (words.length < 3 || words.length > 8 || words.some((w) => !w || w.length > MAX_WORD_CHARS)) {
    return { ok: false, message: "Choose 3 to 8 words." };
  }
  const sentences = Number.isInteger(body.sentences) ? Math.min(10, Math.max(5, body.sentences)) : 5;
  return {
    ok: true,
    input: { words, language: body.language, learnerLocale: body.learnerLocale, level: body.level, sentences },
  };
};

export const validatePracticeInput = (body) => {
  const problem = validateCommon(body);
  if (problem) return { ok: false, message: problem };
  const words = Array.isArray(body.words) ? [...new Set(body.words.map(cleanWord))] : [];
  if (words.length < 1 || words.length > 3 || words.some((w) => !w || w.length > MAX_WORD_CHARS)) {
    return { ok: false, message: "Choose 1 to 3 words." };
  }
  return { ok: true, input: { words, language: body.language, learnerLocale: body.learnerLocale, level: body.level } };
};

export const validateCheckInput = (body) => {
  const problem = validateCommon(body);
  if (problem) return { ok: false, message: problem };
  const word = cleanWord(body.word);
  if (!word || word.length > MAX_WORD_CHARS) return { ok: false, message: `Enter a word of 1 to ${MAX_WORD_CHARS} characters.` };
  const sentence = cleanWord(body.sentence);
  if (!sentence || sentence.length > MAX_SENTENCE_CHARS) {
    return { ok: false, message: `Write a sentence of 1 to ${MAX_SENTENCE_CHARS} characters.` };
  }
  return { ok: true, input: { word, sentence, language: body.language, learnerLocale: body.learnerLocale, level: body.level } };
};

const OPERATIONS = {
  enrich: {
    validate: validateEnrichInput,
    prompt: buildEnrichPrompt,
    temperature: 0.2,
    sanitize: sanitizeEnrichResult,
    respond: (result) => ({ result }),
  },
  echo: {
    validate: validateEchoInput,
    prompt: buildEchoPrompt,
    temperature: 0.6,
    sanitize: sanitizeEchoResult,
    respond: (result) => ({ result }),
  },
  practice: {
    validate: validatePracticeInput,
    prompt: buildPracticePrompt,
    temperature: 0.5,
    sanitize: sanitizePracticeResult,
    // A wrong exercise teaches a mistake, so a second read drops any the proofreader doubts.
    refine: async (result, input, ask) => {
      const verdict = await ask(buildProofreadPrompt({ items: result.items, language: input.language }), 0.1);
      return verdict === undefined ? result : applyProofread(result, verdict);
    },
    respond: (result) => ({ result }),
  },
  check: {
    validate: validateCheckInput,
    prompt: buildCheckPrompt,
    temperature: 0.2,
    sanitize: sanitizeCheckResult,
    respond: (result) => ({ result }),
  },
};

/**
 * @param {object} deps
 * @param {Record<string, string | undefined>} deps.env
 * @param {typeof fetch} deps.fetchImpl
 * @param {() => Promise<object>} deps.getStore  Netlify Blobs store with strong consistency
 * @param {(jws: string, nowMs: number, renewalJws?: string | null) => Promise<{ premium: boolean }>} deps.verifyPremium
 * @param {(input: { text: string, voice: string }) => Promise<{ ok: boolean, busy?: boolean, audio?: Buffer, marks?: number[][] }>} [deps.synthesize]
 * @param {() => number} [deps.now]
 * @param {(event: string, detail?: object) => void} [deps.log]
 */
export const createApiHandler = ({ env, fetchImpl, getStore, verifyPremium, synthesize, now = Date.now, log = () => {} }) => {
  const settings = readSettings(env);
  const projectId = env.ECHOKNOT_FIREBASE_PROJECT_ID?.trim() || FIREBASE_PROJECT_ID;

  return async (req) => {
    const route = new URL(req.url).pathname.replace(/\/+$/, "").split("/").pop();
    const operation = route === "speak" ? SPEAK : OPERATIONS[route];
    if (route !== "quota" && !operation) return errorResponse(404, "not_found", "Unknown endpoint.");

    const expectedMethod = route === "quota" ? "GET" : "POST";
    if (req.method !== expectedMethod) return errorResponse(405, "method_not_allowed", `Use ${expectedMethod}.`);

    const nowMs = now();
    const appCheckFailure = await checkAppCheck(req, settings, { fetchImpl, nowMs, log });
    if (appCheckFailure) return appCheckFailure;

    const bearer = req.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
    let identity;
    try {
      identity = bearer ? await verifyFirebaseIdToken(bearer, { projectId, fetchImpl, nowMs }) : { ok: false, reason: "missing" };
    } catch (error) {
      log("id_token_verify_error", { message: error instanceof Error ? error.message : String(error) });
      return errorResponse(503, "busy", "Sign-in could not be checked. Try again in a minute.");
    }
    if (!identity.ok) {
      log("id_token_rejected", { reason: identity.reason });
      return errorResponse(401, "unauthorized", "Your session expired. Try again.");
    }

    const entitlement = req.headers.get("x-echoknot-entitlement");
    const renewal = req.headers.get("x-echoknot-renewal");
    const premium = entitlement ? await verifyPremium(entitlement, nowMs, renewal) : { premium: false };
    const tier = premium.premium ? "premium" : "free";
    const day = localDay(nowMs, req.headers.get("x-echoknot-time-zone"));

    let store;
    try {
      store = await getStore();
    } catch (error) {
      log("store_error", { message: error instanceof Error ? error.message : String(error) });
      return errorResponse(503, "busy", "AI is busy right now. Try again in a minute.");
    }

    if (route === "quota") {
      const usage = await readUsage(store, identity.uid, day);
      return json(200, { quota: describeQuota(usage, tier) });
    }

    const declaredLength = Number(req.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_BODY_BYTES) return errorResponse(413, "invalid_input", "Request is too large.");
    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody) > MAX_BODY_BYTES) return errorResponse(413, "invalid_input", "Request is too large.");
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return errorResponse(400, "invalid_input", "Request body must be valid JSON.");
    }
    const validation = operation.validate(body && typeof body === "object" ? body : {});
    if (!validation.ok) return errorResponse(400, "invalid_input", validation.message);

    if (route === "speak") {
      return speak({ input: validation.input, store, uid: identity.uid, day, tier, settings, nowMs, synthesize, log });
    }

    const kind = route === "enrich" && validation.input.detail === "full" ? "full" : route;
    if (LIMITS[tier][kind] === 0) {
      return errorResponse(403, "premium_required", "This is part of Echoknot Premium.", { quota: describeQuota(await readUsage(store, identity.uid, day), tier) });
    }

    let reservation;
    try {
      reservation = await reserveCredit(store, identity.uid, day, kind, tier);
    } catch (error) {
      log("quota_store_error", { message: error instanceof Error ? error.message : String(error) });
      return busyResponse();
    }
    if (!reservation.ok) {
      return errorResponse(429, "quota_exceeded", "You've used today's AI for this. It resets at midnight.", {
        quota: describeQuota(reservation.usage, tier),
      });
    }

    const refund = async (reason) => {
      log("refund", { route, reason });
      try {
        return await refundCredit(store, identity.uid, day, kind);
      } catch (error) {
        log("refund_failed", { message: error instanceof Error ? error.message : String(error) });
        return reservation.usage;
      }
    };

    const breaker = await takeGlobalBudget(store, settings, { nowMs, log });
    if (breaker) {
      await refund("breaker");
      return breaker;
    }

    const upstream = await callQwen({
      env,
      fetchImpl,
      prompt: operation.prompt(validation.input),
      jsonMode: true,
      temperature: operation.temperature,
      log,
    });
    if (!upstream.ok) {
      await refund(upstream.busy ? "upstream_busy" : "upstream_error");
      return upstream.busy ? busyResponse() : errorResponse(502, "unavailable", "AI is unavailable right now. Try again later.");
    }

    let result = operation.sanitize(parseJsonObject(upstream.content), validation.input);
    if (result && operation.refine) {
      // A failed second call keeps the first result: it already passed sanitizing.
      const ask = async (prompt, temperature) => {
        const reply = await callQwen({ env, fetchImpl, prompt, jsonMode: true, temperature, log });
        if (!reply.ok) log("refine_failed", { route });
        return reply.ok ? parseJsonObject(reply.content) ?? undefined : undefined;
      };
      result = await operation.refine(result, validation.input, ask);
    }
    if (!result) {
      await refund("bad_output");
      return errorResponse(502, "unavailable", "AI returned something unusable. Try again.");
    }

    return json(200, { ...operation.respond(result), quota: describeQuota(reservation.usage, tier) });
  };
};

const SPEAK = { validate: validateSpeakInput };

const speak = async ({ input, store, uid, day, tier, settings, nowMs, synthesize, log }) => {
  const cacheKey = speechCacheKey(input);
  try {
    const cached = await store.get(cacheKey, { type: "json" });
    if (cached?.audio) return json(200, { audio: cached.audio, marks: cached.marks ?? [] });
  } catch (error) {
    log("speech_cache_read_error", { message: error instanceof Error ? error.message : String(error) });
  }

  let reservation;
  try {
    reservation = await reserveCredit(store, uid, day, "speak", tier);
  } catch (error) {
    log("quota_store_error", { message: error instanceof Error ? error.message : String(error) });
    return busyResponse();
  }
  if (!reservation.ok) {
    return tier === "premium"
      ? errorResponse(429, "quota_exceeded", "You've listened a lot today. Natural voices come back at midnight.", { quota: describeQuota(reservation.usage, tier) })
      : errorResponse(403, "premium_required", "This is part of Echoknot Premium.", { quota: describeQuota(reservation.usage, tier) });
  }
  const refund = async (reason) => {
    log("refund", { route: "speak", reason });
    try {
      await refundCredit(store, uid, day, "speak");
    } catch (error) {
      log("refund_failed", { message: error instanceof Error ? error.message : String(error) });
    }
  };

  const breaker = await takeGlobalBudget(store, settings, { nowMs, log, budget: "speech", dailyLimit: settings.speechDailyLimit });
  if (breaker) {
    await refund("breaker");
    return breaker;
  }

  const spoken = synthesize ? await synthesize(input) : { ok: false, busy: false };
  if (!spoken.ok) {
    await refund(spoken.busy ? "upstream_busy" : "upstream_error");
    return spoken.busy ? busyResponse() : errorResponse(502, "unavailable", "Natural voices are unavailable right now.");
  }
  const reply = { audio: spoken.audio.toString("base64"), marks: spoken.marks };
  try {
    await store.setJSON(cacheKey, reply);
  } catch (error) {
    log("speech_cache_write_error", { message: error instanceof Error ? error.message : String(error) });
  }
  return json(200, { ...reply, quota: describeQuota(reservation.usage, tier) });
};
