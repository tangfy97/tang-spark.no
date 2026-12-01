import { getStore } from "@netlify/blobs";
import { createHandler } from "../echoknot/proxy-core.mjs";

const handler = createHandler({
  env: process.env,
  fetchImpl: fetch,
  getCounterStore: async () => getStore({ name: "echoknot-ai", consistency: "strong" }),
  log: (event, detail = {}) => console.log(JSON.stringify({ fn: "echoknot-ai-chat", event, ...detail })),
});

export default async (req) => handler(req);

export const config = {
  path: "/echoknot/api/ai/chat",
  // Over the limit, Netlify sends the request to echoknot-ai-busy (a 503 the app shows as
  // "try again"), not its default 429, which shipped app builds read as a quota error.
  rateLimit: {
    action: "rewrite",
    to: "/echoknot/api/ai/busy",
    windowLimit: 20,
    windowSize: 60,
    aggregateBy: ["ip", "domain"],
  },
};
