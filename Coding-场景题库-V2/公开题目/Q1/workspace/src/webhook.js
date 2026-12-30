import { ENABLE_LEGACY_RETRY } from "./config.js";
import { processTimeoutCallback } from "./consumer.js";
import { legacyRetryCallback } from "./legacy-retry.js";

export function onPaymentTimeout(eventId) {
  if (ENABLE_LEGACY_RETRY) {
    return legacyRetryCallback(eventId);
  }
  return processTimeoutCallback(eventId);
}
