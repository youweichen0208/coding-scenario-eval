import { DEFAULT_RETRIES } from "./retry.js";

export function runInspection(task, retries = DEFAULT_RETRIES) {
  return { task, retries };
}
