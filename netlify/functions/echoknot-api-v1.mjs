import { getStore } from "@netlify/blobs";
import { createApiHandler } from "../echoknot/api-v1.mjs";
import { verifyPremiumTransaction } from "../echoknot/entitlement.mjs";
import { synthesizeWithAzure } from "../echoknot/speech.mjs";

const log = (event, detail = {}) => console.log(JSON.stringify({ fn: "echoknot-api-v1", event, ...detail }));

const handler = createApiHandler({
  env: process.env,
  fetchImpl: fetch,
  getStore: async () => getStore({ name: "echoknot-ai", consistency: "strong" }),
  verifyPremium: verifyPremiumTransaction,
  synthesize: (input) => synthesizeWithAzure({ ...input, env: process.env, log }),
  log,
});

export default async (req) => handler(req);

export const config = {
  path: "/echoknot/api/v1/*",
  rateLimit: {
    action: "rewrite",
    to: "/echoknot/api/ai/busy",
    windowLimit: 30,
    windowSize: 60,
    aggregateBy: ["ip", "domain"],
  },
};
