# nuxt-multi-app

## 0.12.4

### Patch Changes

- 3a08344: With Vite 8.3+ and `@vitejs/plugin-vue` 6.1.0+, a mounted child with Nuxt's standard `tsconfig.json` no longer needs its standalone `nuxt prepare` before the composition runs or builds.

## 0.12.3

### Patch Changes

- 9a57024: Let a child's dev server serve files from `node_modules` of the root's workspace, so that fonts and other files referenced from CSS load when a nested checkout's packages are installed there.

## 0.12.2

### Patch Changes

- 114c354: Respect `nitro.minify` and `nitro.sourceMap` in the production entry and routing modules.

## 0.12.1

### Patch Changes

- 5fece6a: Report a clear startup error when a `node --import` preload evaluates an application's server bundle before the production entry.
- fb128d3: Use the Nuxt Kit of the application's Nuxt installation, so a package manager can no longer pair Nuxt 4.5 with a newer Kit.
- c5f4394: Fix `nuxt build` failing for applications with prerendered routes. During prerendering, `dispatch()` serves calls to the prerendering application and throws for other applications.

## 0.12.0

### Minor Changes

- 8c5040a: Add `apps[].sharedDependencies` to fail module setup when a listed package does not resolve to the same installed directory from the root application and from the child.

## 0.11.0

### Minor Changes

- e6d24bd: Support Nuxt 4.6 alongside Nuxt 4.5.

## 0.10.0

### Minor Changes

- f985534: In development, wait for applications to start instead of returning 503 to incoming requests and dispatches.

### Patch Changes

- 293b1c3: Fix development server shutdown hanging after an application's first compilation fails.

## 0.9.0

### Minor Changes

- 1ce475f: Fail production builds when an application's Nitro server bundle would load a different version of an external package than its code resolves to ([nitrojs/nitro#4731](https://github.com/nitrojs/nitro/issues/4731)).

## 0.8.0

### Minor Changes

- 68fe768: Add `forwardResponseHeaders` to `createFetch` to copy selected target response headers, such as `Set-Cookie`, to the response of the incoming request.

## 0.7.0

### Minor Changes

- 1a3fd26: Move mounted child build directories into the child's tree and add `apps[].buildDir` to customize their location.

## 0.6.0

### Minor Changes

- 49b4175: Move application outputs to `.output/apps/<app-id>` and mounted child build directories to `<root-build-dir>/multi-app/apps/<app-id>`.
- 39031d3: Rename `stateHandler` to `fallback`, including related exports.

### Patch Changes

- 8369e4c: Export `NuxtMultiAppCreateFetchOptions` from the package root alongside the other request-context types.
- 2ff0d9a: End in-flight development dispatches to the root application when its Nitro worker reloads.
- 832e499: Publish runtime type declarations that no longer reference unpublished source modules.

## 0.5.0

### Minor Changes

- 6551c0b: Allow `createFetch` to inherit explicitly selected headers from the incoming request.

### Patch Changes

- 56795d0: Propagate the signal from a `Request` passed to `createFetch`.

## 0.4.0

### Minor Changes

- f0ee00a: Place child build directories under `.nuxt/multi-app`.

## 0.3.0

### Minor Changes

- 748d04a: Generate a TypeScript solution that checks every Nuxt project in the composition with one command.

### Patch Changes

- cdd7387: Show configured application IDs as a literal union in TypeScript diagnostics.

## 0.2.1

### Patch Changes

- d080281: Keep late Nitro output mutations attached to the root application handler instead of the multiplexer.

## 0.2.0

### Minor Changes

- 6ba4714: Replace application-level routing fields with an ordered `routing` list whose host and path guards can select an application or invoke a resolver.
- 93fdf75: Remove the unused startup context argument from resolver and state-handler factories.
- 1b5c2fa: Write the multiplexer to the standard Nitro server entry, make `nuxt preview` launch it, and store the root Nitro output beside mounted applications.
- 5cd1982: Generate configured application ID types for resolvers, dispatch, and bound fetch clients during `nuxt prepare`.

### Patch Changes

- 3c5b3a3: Expose runtime environment variables through `import.meta.env` in bundled resolver and state-handler modules.

## 0.1.2

### Patch Changes

- faffa6c: Make `@types/node` a peer dependency, and widen supported range.

## 0.1.1

### Patch Changes

- c4dad32: Give a mounted application the global Nuxt Kit context while it loads, so its modules register into it instead of the root application.
- 23120ae: Report the fallback in the startup routing line instead of a separate line that read like a request log.

## 0.1.0

### Minor Changes

- a55a583: Initial beta release.
