export function legacyRetryCallback(eventId) {
  return { eventId, maxAttempts: 5, backoff: "exponential" };
}
