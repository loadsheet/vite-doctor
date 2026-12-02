export function splitByCase(value: string): string[] {
  if (!value) return [];
  const parts: string[] = [];
  let buffer = "";
  let previousUpper: boolean | undefined;
  for (const char of value) {
    if (["-", "_", "/", "."].includes(char)) {
      parts.push(buffer);
      buffer = "";
      previousUpper = undefined;
      continue;
    }
    const isUpper = /\d/.test(char) ? undefined : char !== char.toLowerCase();
    if (previousUpper === false && isUpper === true) {
      parts.push(buffer);
      buffer = "";
    } else if (previousUpper === true && isUpper === false && buffer.length > 1) {
      parts.push(buffer.slice(0, -1));
      buffer = buffer.slice(-1);
    }
    buffer += char;
    previousUpper = isUpper;
  }
  parts.push(buffer);
  return parts;
}
