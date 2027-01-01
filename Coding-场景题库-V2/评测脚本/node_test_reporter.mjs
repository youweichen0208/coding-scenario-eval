// node:test reporter: one JSON line per leaf test, with the full "suite suite test" name that
// --test-name-pattern matches against. Subtests (t.test) belong to their parent test.
export default async function* reporter(source) {
  const open = [];
  const running = [];
  for await (const { type, data } of source) {
    if (type === "test:start") {
      running.length = data.nesting;
      running[data.nesting] = data.name;
      open.push({ nesting: data.nesting, name: data.name, path: running.slice() });
      continue;
    }
    if (type !== "test:pass" && type !== "test:fail") continue;
    const at = open.findLastIndex((t) => t.nesting === data.nesting && t.name === data.name);
    const path = at >= 0 ? open.splice(at, 1)[0].path : [data.name];
    const error = data.details?.error;
    yield JSON.stringify({
      name: path.join(" "),
      path,
      suite: data.details?.type === "suite",
      passed: type === "test:pass",
      inactive: (data.skip !== undefined && data.skip !== false) || (data.todo !== undefined && data.todo !== false),
      detail: error ? String(error.cause?.stack ?? error.cause ?? error.message ?? error).slice(0, 500) : "",
    }) + "\n";
  }
}
