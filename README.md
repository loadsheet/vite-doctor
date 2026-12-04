<p align="center">
  <img src="https://vite-doctor.onmax.me/og/readme-banner.png" alt="Vite Doctor: catch framework bugs AI agents miss" width="100%">
</p>

[![npm version](https://comark-ui.onmax.me/badge.svg?source=npm-version&package=vite-doctor&icon=npm)](https://www.npmjs.com/package/vite-doctor)
[![npm downloads](https://comark-ui.onmax.me/badge.svg?source=npm-downloads&package=vite-doctor&period=month&icon=npm)](https://www.npmjs.com/package/vite-doctor)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)
[![docs](https://comark-ui.onmax.me/badge.svg?label=docs&value=vite-doctor.onmax.me)](https://vite-doctor.onmax.me)

Vite Doctor catches the framework bugs a generic linter and an AI agent miss in Nuxt, Vue, Vite, Nitro, and H3 projects. It reads app code, config, installed packages, and server handlers, follows the runtime versions the framework actually loads, and prints a report an agent can act on: a Diagnostic Code, the file and range, why it matters, and the fix.

[Docs](https://vite-doctor.onmax.me) · [CLI](https://vite-doctor.onmax.me/cli) · [Configuration](https://vite-doctor.onmax.me/cli/configuration) · [CI](https://vite-doctor.onmax.me/cli/ci) · [Nuxt](https://vite-doctor.onmax.me/nuxt) · [Vite](https://vite-doctor.onmax.me/vite) · [Extending Doctor](https://vite-doctor.onmax.me/extending) · [npm](https://www.npmjs.com/package/vite-doctor)

## Run it

From the project root, with dependencies installed:

```bash
pnpm dlx vite-doctor .
```

Doctor needs no config file. It activates Rule Packs from the project's dependencies. Narrow a run to changed lines, one Rule, or stricter presets:

```bash
pnpm dlx vite-doctor . --changed
pnpm dlx vite-doctor . --rules nuxt/fetch/no-raw-fetch-in-setup
pnpm dlx vite-doctor . --strict
pnpm dlx vite-doctor . --fix
```

When a coding agent runs it, Doctor prints the agent report: Diagnostics grouped by code, with remediation, Diagnostic Reference URLs, and commands to verify or rerun. `--format text`, `json`, `sarif`, or `agent` picks a fixed format.

## Nuxt

```bash
pnpm add -D vite-doctor
```

```ts [nuxt.config.ts]
export default defineNuxtConfig({
  modules: ["vite-doctor/nuxt"],
});
```

```bash
pnpm nuxt doctor
```

## Vite, Vue, and Nitro

The `doctor()` plugin covers Vite, Vue, and Nitro projects and picks the matching Diagnostics:

```ts [vite.config.ts]
import { doctor } from "vite-doctor";

export default {
  plugins: [doctor()],
};
```

## CI

Add a script and run it before the build. Doctor reads source and config, not build output:

```json [package.json]
{
  "scripts": {
    "check:doctor": "vite-doctor . --max-warnings 0"
  }
}
```

Don't name the script `doctor`: `pnpm doctor` and `npm doctor` run the package manager's own health check instead.

If your Nuxt project registers `vite-doctor/nuxt`, run `pnpm nuxt prepare` before `pnpm check:doctor` unless your install already runs it. This generates Doctor's Nuxt manifest without a build.

## Check a migration

```bash
pnpm dlx vite-doctor migrate .
pnpm dlx vite-doctor migrate . --to nuxt@5 --format json
```

`migrate` lists the source, dependency, and config changes Nuxt 5, Nitro 3, or H3 v2 needs. It never rewrites the project.

## Extensions

Library authors ship their own Rules as Doctor Extensions, with `createRule`, `defineRulePack`, and `defineDoctorExtension` from `vite-doctor/extension`. A Vite plugin attaches them through `api.doctor`, and a Nuxt module through the `doctor:extendExtensions` hook. [`comark-linter`](https://comark-ui.onmax.me/lint/vite-doctor/) is a published one. See [Extending Doctor](https://vite-doctor.onmax.me/extending).

## License

MIT. Maintainers: see [RELEASING.md](./RELEASING.md).
