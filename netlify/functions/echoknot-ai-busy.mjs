import { busyResponse } from "../echoknot/proxy-core.mjs";

export default async () => busyResponse();

export const config = {
  path: "/echoknot/api/ai/busy",
};
