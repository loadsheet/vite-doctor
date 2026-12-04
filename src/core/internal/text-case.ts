export function upperFirst(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}

export function lowerFirst(value: string): string {
  return value ? value[0].toLowerCase() + value.slice(1) : value;
}

/**
 * The name unimport's scanExports() gives a file's default export: the file name, camelCased only
 * when it contains "-", "_" or ".".
 */
export function defaultExportAutoImportName(fileName: string): string {
  if (!/[-_.]/.test(fileName)) return fileName;
  return lowerFirst(fileName.split(/[-_.]/).filter(Boolean).map(upperFirst).join(""));
}
