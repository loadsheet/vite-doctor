import { createRequire } from "node:module";
import type TypeScript from "typescript";

// Loading these parsers costs more than a fully cached Doctor Run, so they load on first use.
const require = createRequire(import.meta.url);
let typescript: typeof TypeScript | undefined;
type VueCompilerSfc = typeof import("@vue/compiler-sfc");
let vueCompilerSfc: VueCompilerSfc | undefined;

export function loadTypeScript(): typeof TypeScript {
  return (typescript ??= require("typescript"));
}

export function loadVueCompilerSfc(): VueCompilerSfc {
  return (vueCompilerSfc ??= require("@vue/compiler-sfc"));
}
