// Echoknot API v1. The app sends structured input; prompts, limits and Premium checks
// live here.
//
//   GET  /echoknot/api/v1/quota
//   POST /echoknot/api/v1/enrich  { word, language, learnerLocale, level, detail? }
//        detail "basic": meaning, part of speech, article and one example, fast, for capture.
//        detail "full" (default): everything, including grammar forms, phrases and origin.
//        Full entries have their own daily limit ("full"), apart from quick fills ("enrich").
//   POST /echoknot/api/v1/echo    { words[3-8], language, learnerLocale, level, sentences }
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
  buildEchoPrompt,
  buildEnrichPrompt,
  parseJsonObject,
  sanitizeEchoResult,
  sanitizeEnrichResult,
} from "./prompts.mjs";
import { FIREBASE_PROJECT_ID, verifyFirebaseIdToken } from "./identity.mjs";
import { describeQuota, localDay, readUsage, refundCredit, reserveCredit } from "./quota.mjs";
import { busyResponse, callQwen, checkAppCheck, errorResponse, json, readSettings, takeGlobalBudget } from "./shared.mjs";

const MAX_BODY_BYTES = 8 * 1024;
const MAX_WORD_CHARS = 80;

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
};

/**
 * @param {object} deps
 * @param {Record<string, string | undefined>} deps.env
 * @param {typeof fetch} deps.fetchImpl
 * @param {() => Promise<object>} deps.getStore  Netlify Blobs store with strong consistency
 * @param {(jws: string, nowMs: number, renewalJws?: string | null) => Promise<{ premium: boolean }>} deps.verifyPremium
 * @param {() => number} [deps.now]
 * @param {(event: string, detail?: object) => void} [deps.log]
 */
export const createApiHandler = ({ env, fetchImpl, getStore, verifyPremium, now = Date.now, log = () => {} }) => {
  const settings = readSettings(env);
  const projectId = env.ECHOKNOT_FIREBASE_PROJECT_ID?.trim() || FIREBASE_PROJECT_ID;

  return async (req) => {
    const route = new URL(req.url).pathname.replace(/\/+$/, "").split("/").pop();
    const operation = OPERATIONS[route];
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

    const kind = route === "enrich" && validation.input.detail === "full" ? "full" : route;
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

    const result = operation.sanitize(parseJsonObject(upstream.content));
    if (!result) {
      await refund("bad_output");
      return errorResponse(502, "unavailable", "AI returned something unusable. Try again.");
    }

    return json(200, { ...operation.respond(result), quota: describeQuota(reservation.usage, tier) });
  };
};
