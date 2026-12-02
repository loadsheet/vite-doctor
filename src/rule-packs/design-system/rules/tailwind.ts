export function baseUtility(token: string): string {
  return splitVariants(token).pop()!;
}

export function splitVariants(token: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  for (let index = 0; index < token.length; index++) {
    const char = token[index];
    if (char === "\\") index++;
    else if (quote) {
      if (char === quote) quote = "";
    } else if (depth && (char === '"' || char === "'")) quote = char;
    else if (char === "[" || char === "(") depth++;
    else if (char === "]" || char === ")") depth--;
    else if (char === ":" && depth === 0) {
      parts.push(token.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(token.slice(start));
  return parts;
}
