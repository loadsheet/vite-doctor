type Write = typeof process.stdout.write;

let reportWrite: Write | undefined;

/**
 * Keeps stdout for Doctor's own output. While Doctor holds it, anything else written to stdout,
 * such as a config, a Vite plugin, or daisyUI's banner from @shadcn/lint's Tailwind worker, goes
 * to stderr, so a JSON or SARIF report stays parseable. Returns the release; nested holds share
 * the outer one.
 */
export function holdStdout(): () => void {
  if (reportWrite) return () => {};
  const own = Object.getOwnPropertyDescriptor(process.stdout, "write");
  reportWrite = process.stdout.write.bind(process.stdout);
  // One arrow cannot restate write's overloads; it forwards each of them to stderr unchanged.
  process.stdout.write = ((...args: Parameters<Write>) => process.stderr.write(...args)) as Write;
  return () => {
    if (own) Object.defineProperty(process.stdout, "write", own);
    else Reflect.deleteProperty(process.stdout, "write");
    reportWrite = undefined;
  };
}

export function writeStdout(chunk: string | Uint8Array): void {
  if (reportWrite) reportWrite(chunk);
  else process.stdout.write(chunk);
}
