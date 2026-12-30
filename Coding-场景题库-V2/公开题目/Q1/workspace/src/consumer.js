export const MAX_ATTEMPTS = 2;

export function processTimeoutCallback(eventId) {
  return { eventId, maxAttempts: MAX_ATTEMPTS, queue: "retryQueue" };
}
