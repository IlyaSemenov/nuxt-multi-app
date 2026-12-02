# nuxt-multi-app

Run several independent Nuxt applications behind one HTTP server.

Each application keeps its own Nuxt configuration, modules, server routes, styles, assets, and generated types.
Routing selects one application to handle each request; pages load that application's browser bundle.

Use this when several Nuxt applications have to ship as a single service without merging their configurations.
It is not client-side microfrontend composition.

> This is a community module, not maintained by the Nuxt core team.
> Nuxt core tracks a broader [multi-app initiative](https://github.com/nuxt/nuxt/issues/21635); this package is independent of it.

## Status

Beta, tied to Nuxt `~4.5.2 || ~4.6.1`.
The module builds on internal Nuxt, Nitro, and Vite APIs, so each Nuxt minor needs its own release.

## Installation

```sh
npm install nuxt-multi-app
```

## Quick start

One application is the root: its `dev` and `build` commands run the whole composition, and its server accepts incoming requests.

Add the module to the root application's `nuxt.config.ts`, declare the applications under `root` and `apps`, then list their routing rules under `routing`:

```ts
// apps/landing/nuxt.config.ts
export default defineNuxtConfig({
  modules: ["nuxt-multi-app"],

  multiApp: {
    root: { id: "landing" },
    apps: [{ id: "tenant", rootDir: "../tenant" }],
    routing: [
      { hosts: ["example.com", "www.example.com"], app: "landing" },
      { hosts: ["*.example.com"], app: "tenant" },
    ],
  },
})
```

Each application declares:

- `id`: unique name; the root may omit it and defaults to `root`;
- `rootDir`, children only: its directory relative to the root application.

A child loads its own `nuxt.config` and inherits nothing from the root — no modules, plugins, styles, routes, or dependencies.

## Routing rules

`nuxt-multi-app` runs `multiApp.routing` from top to bottom and uses the first rule that selects an application.
Alternatives inside `hosts` or `paths` use OR semantics, while distinct fields in one rule use AND semantics.
A rule with only `app` matches every request that reaches it.
If no rule selects an application, the built-in response is 404.

The selected application handles its pages, assets, API routes, HMR, and WebSocket upgrades.

In the quick start, `example.com` and `www.example.com` go to `landing`, subdomains go to `tenant`, and every other host gets a 404.

### Route by hostname

Use a `hosts` rule when you know the domains at build time:

```ts
{ hosts: ["example.com", "*.example.com"], app: "landing" }
```

You can write an exact hostname, `example.com`, or a leading wildcard, `*.example.com` — it covers `blog.example.com`, but not `example.com` itself.
Matching ignores case and the port.

### Route by path

Use a `paths` rule when an application owns a complete URL namespace:

```ts
{
  paths: ["/api", "/_e2e"],
  app: "tenant",
}
```

`/api` matches `/api` and every path below `/api/`, but not `/apiary`.
The server compares the raw pathname without its query string and without decoding or normalizing path segments.
A trailing slash in configuration is ignored.

Add both guards to require a host and a path match:

```ts
{
  hosts: ["admin.example.com"],
  paths: ["/internal"],
  app: "admin",
}
```

Do not route a single HTML path this way: the page's assets and HMR requests live under different paths and would still go elsewhere.

### Route with a resolver

`nuxt build` bakes the ordered routing rules into the output.
Use a resolver when hostnames are known only at runtime, such as when the same `.output` runs in e2e, staging, and production environments:

```ts
// apps/landing/multi-app-resolver.ts
import { defineMultiAppResolver } from "nuxt-multi-app"

export default defineMultiAppResolver(() => {
  const landingHost = new URL(import.meta.env.APP_BASE_URL!).hostname
  return (host) => (host === landingHost ? "landing" : "tenant")
})
```

```ts
multiApp: {
  routing: [
    { resolver: "./multi-app-resolver.ts" },
  ],
}
```

`defineMultiAppResolver()` accepts a resolver factory.
The factory runs once during server startup and returns a resolver.

The resolver runs when a request reaches its routing rule and all guards match.
For that request, return:

- an application ID to route there;
- `undefined` to continue with the next rule;
- `false` to answer as if nothing matched.

A resolver rule may also have `hosts` and `paths` guards.
If a guard does not match, the resolver is not called; if every guard matches, the resolver decides according to the return values above.

**Caveat.** The resolver factory runs outside every application's Nuxt context, so it can use `import.meta.env` and ordinary project modules, but no Nuxt composables.

## Configuring child applications

A child starts from its own `nuxt.config`.

Add `overrides` to an `apps` entry to apply configuration only while the child runs under the root, such as an alias that resolves differently in standalone mode, or a Nuxt layer that the root owns:

```ts
{
  id: "tenant",
  rootDir: "../tenant",
  overrides: {
    alias: {
      "#tenant-backend": fileURLToPath(new URL("./server/tenant-backend.ts", import.meta.url)),
    },
    extends: [fileURLToPath(new URL("./layers/shared-account", import.meta.url))],
  },
}
```

`overrides` reaches the child exactly as written: Nuxt resolves relative paths in it from the child's directory and leaves alias values alone, so write paths as absolute.

### Shared dependencies

A child often runs code that resolves packages from the root's directory, such as workspace packages of the root it imports or root code mounted through `overrides`.
That code and the child's own code work together only when both resolve a package to one installation.
Otherwise the child loads two copies: a dependency injection container, an ORM, or an error-tracking SDK then keeps two separate states, and errors surface far from their cause.
The option does not make applications share module instances: each application still loads its own copy, as described in [Isolation and limitations](#isolation-and-limitations).

This happens with a nested checkout whose packages belong to the root's workspace:

```text
package.json         # workspaces: ["apps/*", "billing/apps/*", "billing/packages/*"]
node_modules/        # one install for every workspace package
apps/landing/        # root application
billing/             # nested checkout of another repository
└── apps/web/        # child application
```

List the packages that must come from one installation in `sharedDependencies` of the child:

```ts
// apps/landing/nuxt.config.ts
multiApp: {
  apps: [
    {
      id: "billing",
      rootDir: "../../billing/apps/web",
      sharedDependencies: ["ripple-di", "orchid-orm", "@sentry/nuxt"],
    },
  ],
}
```

Module setup in `nuxt dev`, `nuxt prepare`, and `nuxt build` looks up each listed package from the root application's directory and from the child's directory, through the nearest `node_modules` directories as Node does.
Setup fails before any child application loads unless both lookups reach the same real directory, or when a package is not installed for one of the applications.
The error names the package, the child, and both directories.

Different directories usually mean that the child was installed separately from the root, for example by an install run inside the nested checkout, or that it is linked to another checkout or worktree of the root.

The lookup ignores package `exports`, so packages that export only subpaths or only types are found as well.

Only the listed packages are checked, because applications may intentionally use other versions of a package or bundle their own copy with `nitro.externals.inline`.

The [external package version check](#external-package-versions) addresses a related problem with other trade-offs:

- it runs only during `nuxt build`, while `sharedDependencies` is checked in every mode;
- it inspects the imports of every server bundle, while `sharedDependencies` checks only the listed packages;
- it compares version numbers, while `sharedDependencies` also rejects two installations of the same version.

### Generated types

`nuxt prepare` writes type files for the root and every child without building bundles.

A mounted child generates files in `<child>/.nuxt/cache/nuxt-multi-app/<root-id>-<hash>`, with a separate directory for each composition.
The child's standalone `nuxt prepare` and `nuxt build` preserve this directory; `nuxt cleanup` deletes it.

The mounted child's TypeScript compiles with `vite.tsconfig` set to `tsconfig.app.json` from this directory.
Set `vite.tsconfig` in the child's configuration or in its `overrides` to compile with another file.
Vite honors this setting from 8.3, and `<script lang="ts">` in Vue components also needs `@vitejs/plugin-vue` 6.1.0 or later.
Earlier versions compile with the child's own `tsconfig.json`; when it references projects of the child's standalone build, as Nuxt's standard one does, run the child's standalone `nuxt prepare` first.

The root also writes `.nuxt/tsconfig.multi-app.json` (in the root's `typesDir` when one is set), a TypeScript solution that references every generated project in the composition.
Check the root and every mounted child with the Vue-aware TypeScript checker used by your project, such as `vue-tsc`:

```sh
vue-tsc -b --noEmit apps/landing/.nuxt/tsconfig.multi-app.json
```

Resolver and fallback files are added to the root's generated `tsconfig.node.json`, and `event.context.nuxtMultiApp` is typed in every application's Nitro types.
Running `nuxt prepare` also generates the configured application IDs, so resolver results, `dispatch()`, and `createFetch()` reject unknown IDs during type checking.

### Custom build directories

Set `apps[].buildDir` to change a mounted child's build directory.
Relative paths are resolved from the root application's directory.
Package imports from the chosen directory must resolve to the child's dependencies.
Use a separate directory for each mounted application, distinct from its standalone build directory.

## Calling another application during SSR

A page rendered by one application sometimes needs an API route that belongs to another one.
`event.context.nuxtMultiApp.dispatch()` calls it without a public round trip:

```ts
export default defineEventHandler(async (event) => {
  const request = new Request(new URL("/api/rpc/posts", getRequestURL(event)), {
    method: "POST",
    headers: {
      cookie: getHeader(event, "cookie") ?? "",
      "content-type": "application/json",
    },
    body: JSON.stringify({ title: "Hello" }),
  })

  return event.context.nuxtMultiApp.dispatch("tenant", request, {
    signal: event.context.nuxtMultiApp.signal,
  })
})
```

`dispatch(id, request, options?)` takes the target application's `id` and a Web `Request`, and returns that application's Web `Response` with a streaming body.
Routing happens by `id` alone: the URL's origin never selects the target and never reaches the public network, so reuse the incoming one instead of inventing a hostname.

Nothing is forwarded implicitly.
Cookies, authorization, tracing, and the original Host header travel only when you set them on the outgoing request.

- An unknown ID throws.
- A call to an application that is still loading in development waits until it loads.
- A target that is shutting down answers 503 with `Retry-After: 1`.
- The call is cancelled when its signal aborts or the server starts shutting down.
- While `nuxt build` prerenders an application's routes, only that application runs: a call to itself works, a call to another application throws.

Use `createFetch(id, options?)` when the caller is a client library configured with a `fetch` function: it builds the `Request` for you and dispatches it to that application.

```ts
const fetch = event.context.nuxtMultiApp.createFetch("tenant")
const response = await fetch(new URL("/api/rpc/posts", getRequestURL(event)), { method: "POST" })
```

Everything above still applies, and the call aborts with the incoming request; a `signal` on `createFetch()` or on the call itself narrows that.

Use `inheritRequestHeaders` to copy selected headers from the incoming HTTP request when the fetch call does not provide them:

```ts
const fetch = event.context.nuxtMultiApp.createFetch("tenant", {
  inheritRequestHeaders: ["cookie", "host"],
})
```

The allowlist is empty by default, including for sensitive headers such as `authorization` and `x-forwarded-*`.
The final `Request` follows the standard Fetch API precedence for `Request` and `RequestInit`, and an explicitly present header, including an empty value, prevents inheritance.
The application ID still selects the target; an inherited Host header is request data available to that application's middleware and routes.

Use `forwardResponseHeaders` when the caller consumes the target's response itself, for example while rendering a page, and selected headers of that response must still reach the browser:

```ts
export default defineEventHandler(async (event) => {
  const fetch = event.context.nuxtMultiApp.createFetch("tenant", {
    inheritRequestHeaders: ["cookie"],
    forwardResponseHeaders: ["set-cookie"],
  })
  const response = await fetch(new URL("/api/session", getRequestURL(event)))
  // Cookies the target set are already on this handler's response.
  return { session: await response.json() }
})
```

The allowlist is empty by default.
Each `Set-Cookie` value of the target is added to the cookies already set on the incoming response, while any other forwarded header replaces the current value.
The caller still receives the complete response, and headers can be forwarded only before the incoming response has started.

Do not forward headers of a response that the handler returns as is: h3 copies the headers of a returned `Response` itself, so forwarded cookies would be sent twice.

In development the call crosses a private local socket; in production it reaches the target's Nitro handler inside the same process.

Both live on the server event, so neither reaches the browser.
Browser requests arrive at the owning application through the configured routing rules instead.

## Readiness endpoint

Set `readinessPath` to add a readiness endpoint at that path:

```ts
multiApp: {
  readinessPath: "/__app/ready",
}
```

The server answers it before routing, and reports whether every application has finished loading: 200 with `{"ready":true}` when they all have, 503 while one is still starting or has failed.

This mostly helps in development and in tests, where applications load in the background while the server already accepts requests.
In production every application loads before the server listens, so a server that answers at all is ready.

Set `multiApp.debug` to add a per-application breakdown to the body.

## Fallback responses

When no application can serve a request, the module answers it with a fallback response.
When no routing rule selects an application, the built-in response is 404; a resolver failure produces 500.
Development adds 500 after an application has failed to load and 503 while one is shutting down.

Set `fallback` to replace those responses with your own:

```ts
// apps/landing/multi-app-fallback.ts
import { defineMultiAppFallback } from "nuxt-multi-app"

export default defineMultiAppFallback(() => (reason, _request, response) => {
  const failed = reason.type === "failed" || reason.type === "resolver-error"
  response.statusCode = reason.type === "unmatched" ? 404 : failed ? 500 : 503
  response.end(reason.type)
})
```

```ts
multiApp: {
  fallback: "./multi-app-fallback.ts",
}
```

`defineMultiAppFallback()` accepts a factory that runs once during server startup.
The file and its dependencies are bundled into the production output.
The fallback returned by the factory receives one of these reasons:

- `unmatched`: no application matched the request;
- `resolver-error`: the resolver threw;
- `closing`: the application is shutting down (development only);
- `failed`: the application failed to load (development only).

## Running in development

Run `nuxt dev` on the root application; it starts every child behind the same server:

```sh
npx nuxt dev apps/landing
```

Each application gets its own Vite and Nitro instance, and serves its own pages, server routes, and HMR.
Requests and dispatches to an application that is still starting wait until it is ready.
Editing a child's `nuxt.config` restarts every mounted application.

Vite checks hostnames after routing, not before.
If a custom development hostname comes back as `403 Blocked request`, add it to `vite.server.allowedHosts` of the application that handles it.

Vite also limits which files it serves.
Each child's `vite.server.fs.allow` includes `node_modules` of the root's workspace, so that a [nested checkout](#shared-dependencies) can load fonts and other files that CSS refers to from packages installed there.
If any other file comes back as `403 Restricted`, add its directory to `vite.server.fs.allow` of the application that handles it.

## Building for production

Run `nuxt build` on the root application; it builds every child and writes one process entry to run:

```sh
npx nuxt build apps/landing
npx nuxt preview apps/landing
# or: node apps/landing/.output/server/index.mjs
```

Everything lands in the root application's `.output`:

```text
.output/
├── nitro.json           # Nitro build metadata and preview command
├── apps/<app-id>/       # Nitro bundle and public assets for every application
└── server/
    ├── index.mjs        # process entry point
    └── multi-app.json   # applications and routing the server reads
```

The root application uses the same `apps/<app-id>` layout as its children.
The standard Nitro entry combines those isolated outputs behind one server process.

The entry and the bundled routing resolvers and fallback in `server/` follow the root application's `nitro.minify` and `nitro.sourceMap`, like its Nitro bundle, and their source maps leave out the original sources.

The entry listens on `NITRO_PORT` or `PORT`, default `3000`, and on `NITRO_HOST` or `HOST` when one is set, like Nitro's `node-server` preset.

On `SIGINT` or `SIGTERM` the server stops accepting requests, gives active responses and dispatch calls up to `shutdownTimeout` to finish, and then closes every application.

Routes an application lists for prerendering are rendered by that application's own Nitro bundle during `nuxt build`, and their files are served from its public assets.

### Preloaded modules

The entry loads every application's server bundle itself and attaches it to the composition while importing it.
A module preloaded with `node --import`, such as an error-tracking SDK's server configuration, must not import an application's server chunks, directly or through code it shares with the application.

### External package versions

Nitro imports external packages in the server bundle by their bare names, so when bundled code resolves one package to two installed versions, production loads one of them for all importers ([nitrojs/nitro#4731](https://github.com/nitrojs/nitro/issues/4731)).
In a composition this happens when root code mounted into a child resolves packages from the root's directory.

`nuxt build` fails when an application's server bundle imports different versions of one external package, or when its output would load another version than an import resolved to.
Align the versions, remove the imports of the version you do not need, or bundle the package with `nitro.externals.inline`, set in `overrides` for a mounted child:

```ts
overrides: {
  nitro: {
    externals: {
      inline: ["orchid-orm"]
    }
  }
}
```

Bundling changes how a package loads; check packages with native add-ons or files they read at run time.

The check has limits:

- It compares version numbers only, so copies of one version with different patches or peer dependencies count as one package; list such packages in [`sharedDependencies`](#shared-dependencies) to require one installation.
- It does not see imports the bundler cannot resolve, such as `createRequire()` or computed specifiers.
- It also counts imports that tree shaking removes, because Nitro packages their version anyway.

## Module options

| Option            | Description                                           | Default          |
| ----------------- | ----------------------------------------------------- | ---------------- |
| `root`            | ID for the root application.                          | `{ id: "root" }` |
| `apps`            | Child applications to load.                           | `[]`             |
| `routing`         | Non-empty ordered application and resolver rules.     | —                |
| `fallback`        | Path to a custom fallback-response file.              | —                |
| `readinessPath`   | Path of a readiness endpoint answered before routing. | —                |
| `shutdownTimeout` | Maximum shutdown wait in milliseconds.                | `30000`          |
| `debug`           | Log request routing and application lifecycle events. | Nuxt `debug`     |

`root` accepts only `id` and always refers to the Nuxt application that loads the module.

## Isolation and limitations

Applications share nothing that is built: configuration, module instances, generated files, client assets, Nitro bundles, and production dependency copies are separate.

They do share one operating-system process, and with it `process.env`, `globalThis`, signal handlers, and native resources.
Anything installing process-wide hooks, such as some observability SDKs, has to run once rather than once per application.

`nitro.externals.trace: false` is rejected because it lets applications share server dependency instances.

Supported Nitro presets are `node`, `node-listener`, and `node-server`.
`node-cluster`, serverless and edge presets, prerender-only output, HTTPS termination inside Nitro, and multiple public listeners are out of scope.

The generated server is tested on Node.
It may run on Bun through Bun's Node compatibility layer, but Bun is not part of the integration test matrix.

The integration suite runs on Linux in CI; Windows is not tested.
