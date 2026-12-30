import { SMS_RETRY_DELAY_MS } from "./config.js";

export async function handleSmsResponse(statusCode) {
  if (statusCode === 429) {
    // Note: does not inspect Retry-After header
    return { retryAfterMs: SMS_RETRY_DELAY_MS, inspectedRetryAfter: false };
  }
  return { retryAfterMs: 0, inspectedRetryAfter: false };
}
