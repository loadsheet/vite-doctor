import type { Program } from "oxc-parser";
import type {
  AutoImportEntry,
  DoctorFramework,
  NuxtProjectInfo,
  RuleContext,
} from "../../../../core/index.js";
import type { HostImportResolver } from "../../../../core/internal/host-imports.js";
import type { LocatedStore, StoreDefinition } from "../shared.js";
import type { EnvironmentResolution } from "./environment.js";

export type Registrations = Array<[string, AutoImportEntry]>;

export type NamesByStore<S extends StoreDefinition> = Map<LocatedStore<S>, string[]>;

/** What a store resolver keeps between calls: the stores by file and its caches. */
export interface ResolverState<S extends StoreDefinition> {
  ctx: RuleContext;
  useHostImports: boolean;
  byFile: Map<string, LocatedStore<S>[]>;
  programs: Map<string, Program | null | undefined>;
  companionExtensions: Map<string, Set<string> | null>;
  resolutions: EnvironmentResolution[];
  resolveImport: HostImportResolver | undefined;
  resolvedImports: Map<string, string | undefined>;
  frameworks: Map<string, DoctorFramework>;
  inventories: Map<NuxtProjectInfo, { shared: Registrations; relative: Registrations }>;
  packageIndexes: Map<string, NamesByStore<S>>;
  directoryIndexes: Map<string, NamesByStore<S>>;
}
