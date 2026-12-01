import { busyResponse } from "../echoknot/shared.mjs";

export default async () => busyResponse();

export const config = {
  path: "/echoknot/api/ai/busy",
};
