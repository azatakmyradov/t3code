import {
  FORK_DESKTOP_SCHEME,
  FORK_DEVELOPMENT_SCHEME,
  FORK_MOBILE_SCHEME,
  FORK_PREVIEW_SCHEME,
} from "@t3tools/shared/forkIdentity";
import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "content-encoding",
  "dpop",
  "if-none-match",
  "if-modified-since",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;
export const browserApiCorsExposedHeaders = ["etag"] as const;

/** Origins of the Electron renderer, packaged and dev. */
export const DESKTOP_RENDERER_ORIGINS = [
  "t3code://app",
  "t3code-dev://app",
  `${FORK_DESKTOP_SCHEME}://app`,
  `${FORK_MOBILE_SCHEME}://app`,
  `${FORK_DEVELOPMENT_SCHEME}://app`,
  `${FORK_PREVIEW_SCHEME}://app`,
] as const;

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
