import { existsSync } from "node:fs"
import { join } from "node:path"

import { buildNuxt, loadNuxt, writeTypes } from "nuxt/kit"
import type { Nuxt, NuxtConfig } from "nuxt/schema"

import type { NormalizedAppOptions } from "../options"
import { withGlobalNuxtContext } from "./compat"
import { configureNuxtApp, type RuntimeSettings } from "./configure"

/** How a mounted child is loaded: served in development, prepared for types, or built for production. */
export type ChildMode =
  | { type: "dev"; devServer: NuxtConfig["devServer"]; rootWorkspaceDir: string }
  | { type: "prepare" }
  | { type: "build"; outputDir: string }

/** Load a mounted child from its own configuration plus the documented mount overrides. */
export async function loadChildNuxt(
  app: NormalizedAppOptions,
  mode: ChildMode,
  settings: RuntimeSettings,
) {
  const nuxt = await loadNuxt({
    cwd: app.rootDir,
    dev: mode.type === "dev",
    ready: false,
    dotenv: false,
    overrides: childOverrides(app, mode),
  })
  // Vite and `@vitejs/plugin-vue` otherwise compile TypeScript with the child's `tsconfig.json`,
  // and Nuxt's standard one references the projects of the standalone build directory.
  const tsconfig = join(app.buildDir, "tsconfig.app.json")
  nuxt.options.vite.tsconfig ??= tsconfig
  // Nuxt 4.5 can start Vite in a production build before this file exists.
  if (mode.type === "build") {
    nuxt.hook("build:before", async () => {
      if (!existsSync(tsconfig)) await nuxt.runWithContext(() => writeTypes(nuxt))
    })
  }
  configureNuxtApp(nuxt, app, settings)
  return nuxt
}

/** Build a loaded child once while it owns the global Kit context, then close it. */
export async function buildChildOnce(nuxt: Nuxt, afterBuild?: () => Promise<void>) {
  try {
    await withGlobalNuxtContext(nuxt, async () => {
      await nuxt.ready()
      await buildNuxt(nuxt)
      await afterBuild?.()
    })
  } finally {
    await nuxt.close()
  }
}

/** Build the complete set of documented root-to-child overrides. */
function childOverrides(app: NormalizedAppOptions, mode: ChildMode): NuxtConfig {
  const overrides = app.overrides
  return {
    ...overrides,
    // Nuxt's internal prepare mode generates templates without starting a normal build.
    ...(mode.type === "prepare" ? { _prepare: true } : undefined),
    buildDir: app.buildDir,
    // Nuxt 4.6 writes types beside the child's standalone build when only buildDir is overridden.
    typesDir: app.buildDir,
    // A mounted child has no listener of its own, so it describes the root's public one.
    ...(mode.type === "dev"
      ? { devServer: { ...mode.devServer, ...overrides.devServer } }
      : undefined),
    ...(mode.type === "build"
      ? {
          nitro: {
            ...overrides.nitro,
            output: { ...overrides.nitro?.output, dir: mode.outputDir },
          },
        }
      : undefined),
    // Vite's default cache lives under the child root and would be shared with standalone runs.
    vite: {
      ...overrides.vite,
      cacheDir: `${app.buildDir}/cache/vite`,
      // A nested checkout is its own Nuxt workspace, while its packages may be installed in the root's.
      // Vite serves imported modules from anywhere, but not the files that CSS refers to, such as fonts.
      // Only the installed packages are allowed: the child does not inherit the root's `fs.deny`,
      // so allowing the whole workspace would expose files that the root restricts.
      ...(mode.type === "dev"
        ? {
            server: {
              ...overrides.vite?.server,
              fs: {
                ...overrides.vite?.server?.fs,
                allow: [
                  ...(overrides.vite?.server?.fs?.allow ?? []),
                  join(mode.rootWorkspaceDir, "node_modules"),
                ],
              },
            },
          }
        : undefined),
    },
  } as NuxtConfig
}
