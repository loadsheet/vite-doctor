import { defineNuxtModule } from "nuxt/kit";
import type { Nuxt, NuxtModule } from "nuxt/schema";
import type { DoctorConfig, NuxtDoctorManifest, NuxtModuleSource } from "../../core/index.js";
import { setupNuxtDoctor } from "./module/hooks.js";

export { writeManifest } from "./module/manifest.js";
export type { NuxtDoctorManifest, NuxtModuleSource } from "../../core/index.js";

export type NuxtDoctorModuleOptions = DoctorConfig;

type HookResult = void | Promise<void>;

export interface NuxtDoctorHooks {
  /**
   * Register Doctor Extension entry modules. Push an absolute path, a `file:` URL, or a module
   * specifier resolvable from the Nuxt root. The entry's default export must be a Doctor Extension.
   * The Nuxt 4 Bridge records entries in Project Inventory, and the Nuxt Doctor Command loads them.
   */
  "doctor:extendExtensions": (entries: string[]) => HookResult;
  /** Add Nuxt module source directories to the Doctor Run source inventory. */
  "doctor:extendSources": (sources: NuxtModuleSource[]) => HookResult;
  /** Inspect or amend the Nuxt manifest before the Nuxt 4 Bridge writes it. */
  "doctor:context": (context: { nuxt: Nuxt; manifest: NuxtDoctorManifest }) => HookResult;
}

declare module "nuxt/schema" {
  interface NuxtHooks extends NuxtDoctorHooks {}
}

const nuxtDoctorModule: NuxtModule<NuxtDoctorModuleOptions> = defineNuxtModule({
  meta: {
    name: "vite-doctor",
    configKey: "doctor",
    compatibility: { nuxt: ">=4.1.0" },
    docs: "https://vite-doctor.onmax.me/nuxt",
  },
  setup: setupNuxtDoctor,
});

export default nuxtDoctorModule;
