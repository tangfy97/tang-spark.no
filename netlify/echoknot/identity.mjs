import { verifyRs256Jwt } from "./jwt.mjs";

export const FIREBASE_PROJECT_ID = "echoknot-97";
export const FIREBASE_PROJECT_NUMBER = "768996677236";
export const IOS_APP_ID = "1:768996677236:ios:3493ee26ac4428705d6321";

const APP_CHECK_JWKS_URL = "https://firebaseappcheck.googleapis.com/v1/jwks";
const ID_TOKEN_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const CLOCK_SKEW_S = 300;

/**
 * Firebase App Check token (RS256 JWT).
 * https://firebase.google.com/docs/app-check/custom-resource-backend
 */
export const verifyAppCheckToken = async (token, { projectNumber, appIds, fetchImpl, nowMs }) => {
  const result = await verifyRs256Jwt(token, { jwksUrl: APP_CHECK_JWKS_URL, fetchImpl, nowMs });
  if (!result.ok) return result;
  const { payload } = result;

  if (payload.iss !== `https://firebaseappcheck.googleapis.com/${projectNumber}`) {
    return { ok: false, reason: "bad_issuer" };
  }
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(`projects/${projectNumber}`)) return { ok: false, reason: "bad_audience" };
  if (appIds.length > 0 && !appIds.includes(payload.sub)) return { ok: false, reason: "unknown_app" };

  return { ok: true, appId: payload.sub };
};

/**
 * Firebase Auth ID token, anonymous or Apple.
 * https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library
 */
export const verifyFirebaseIdToken = async (token, { projectId, fetchImpl, nowMs }) => {
  const result = await verifyRs256Jwt(token, { jwksUrl: ID_TOKEN_JWKS_URL, fetchImpl, nowMs });
  if (!result.ok) return result;
  const { payload } = result;
  const nowS = nowMs / 1000;

  if (payload.iss !== `https://securetoken.google.com/${projectId}`) return { ok: false, reason: "bad_issuer" };
  if (payload.aud !== projectId) return { ok: false, reason: "bad_audience" };
  if (typeof payload.iat !== "number" || payload.iat > nowS + CLOCK_SKEW_S) return { ok: false, reason: "bad_iat" };
  if (typeof payload.auth_time !== "number" || payload.auth_time > nowS + CLOCK_SKEW_S) {
    return { ok: false, reason: "bad_auth_time" };
  }
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.length > 128) {
    return { ok: false, reason: "bad_subject" };
  }

  return {
    ok: true,
    uid: payload.sub,
    isAnonymous: payload.firebase?.sign_in_provider === "anonymous",
  };
};
