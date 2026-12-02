export function baseUtility(token: string): string {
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
    else if (char === ":" && depth === 0) start = index + 1;
  }
  return token.slice(start);
}
