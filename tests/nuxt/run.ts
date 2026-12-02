import assert from "node:assert/strict"
import { once } from "node:events"
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { connect, createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import ts from "typescript"

import { mountedWebBuildDir, readViteSnapshots } from "./snapshots"

const root = resolve(import.meta.dir, "../..")
const fixture = join(root, "tests/fixtures")
const workspace = await mkdtemp(join(tmpdir(), "nuxt-multi-app-"))
const portable = await mkdtemp(join(tmpdir(), "nuxt-multi-app-output-"))

const nuxtVersion = process.argv[2] ?? "4.6.1"
const hosts = { root: "landing.localhost", web: "foo.tenant.localhost" }
const NESTED_CHECKOUT_ASSET = "node_modules/font-probe/font.woff2"

/** Whether owned processes get their own process group, which Windows lacks. */
const OWN_GROUP = process.platform !== "win32"
const owned = new Set<OwnedProcess>()
type OwnedProcess = ReturnType<typeof spawnOwned>

/**
 * Start a Nuxt CLI or server whose whole process tree the test owns: it runs in its own process
 * group, so that its forks can be signalled with it, and whatever is left of it is killed before the
 * workspace is removed.
 */
function spawnOwned(
  command: string[],
  options: { cwd: string; env: Record<string, string | undefined>; output?: "inherit" | "pipe" },
) {
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    env: options.env,
    stdout: options.output ?? "inherit",
    stderr: options.output ?? "inherit",
    detached: OWN_GROUP,
  })
  owned.add(child)
  return child
}

/** Signal an owned process together with every process it started. */
function signalGroup(child: OwnedProcess, signal: NodeJS.Signals) {
  if (OWN_GROUP) process.kill(-child.pid, signal)
  else child.kill("SIGKILL")
}

/** Whether any process of an owned process group is still running. */
function groupRunning(child: OwnedProcess) {
  if (!OWN_GROUP) return child.exitCode === null
  try {
    process.kill(-child.pid, 0)
    return true
  } catch (error) {
    // macOS reports EPERM for a group whose remaining members are zombies; live members of a group
    // the test started could always be signalled.
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ESRCH" || code === "EPERM") return false
    throw error
  }
}

/**
 * Fail unless every process of an owned group is gone shortly after its leader exited. Orphaned
 * descendants may still be exiting, and Linux counts them while they wait for init to reap them.
 */
async function assertGroupStopped(child: OwnedProcess, message: string) {
  // Without process groups there is nothing left to check once the child itself has exited.
  if (!OWN_GROUP) return
  const deadline = Date.now() + 5_000
  while (groupRunning(child) && Date.now() < deadline) await Bun.sleep(50)
  if (!groupRunning(child)) return
  const processes = Bun.spawnSync(["ps", "-eo", "pid=,pgid=,stat=,args="]).stdout.toString()
  const left = processes
    .split("\n")
    .filter((line) => line.trim().split(/\s+/)[1] === String(child.pid))
  assert.fail(`${message}:\n${left.join("\n")}`)
}

async function stopOwnedProcesses() {
  for (const child of owned) {
    if (groupRunning(child)) signalGroup(child, "SIGKILL")
    await child.exited
  }
}

/** Wait for a result with a deadline, so a hung process fails instead of passing as an exit code. */
async function within<T>(result: Promise<T>, timeout: number, description: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${description}: timed out`)), timeout)
  })
  try {
    return await Promise.race([result, deadline])
  } finally {
    clearTimeout(timer)
  }
}

async function run(command: string[], cwd: string, env = process.env) {
  const child = Bun.spawn(command, { cwd, env, stdout: "inherit", stderr: "inherit" })
  if ((await child.exited) !== 0) throw new Error(`Command failed: ${command.join(" ")}`)
}

async function unusedPort() {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No TCP port assigned")
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
  return address.port
}

async function waitUntil(
  child: ReturnType<typeof Bun.spawn>,
  check: () => Promise<boolean>,
  description: string,
  timeout = 90_000,
) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`${description}: server exited early`)
    if (await check().catch(() => false)) return
    await Bun.sleep(100)
  }
  throw new Error(`${description}: timed out`)
}

async function waitUntilReady(origin: string, child: ReturnType<typeof Bun.spawn>) {
  await waitUntil(
    child,
    async () => (await fetch(`${origin}/__nuxt_multi_app/ready`)).ok,
    "Nuxt applications did not become ready",
  )
}

async function request(origin: string, path: string, host: string, init: RequestInit = {}) {
  return fetch(`${origin}${path}`, {
    ...init,
    headers: { ...Object.fromEntries(new Headers(init.headers)), host },
  })
}

async function assertResponse(
  origin: string,
  path: string,
  host: string,
  expectedStatus: number,
  expectedText: string | string[],
) {
  const response = await request(origin, path, host)
  const body = await response.text()
  const expected = Array.isArray(expectedText) ? expectedText : [expectedText]
  if (response.status !== expectedStatus || expected.some((part) => !body.includes(part))) {
    throw new Error(
      `${host}${path}: expected ${expectedStatus} containing ${expected.join(", ")}, got ${response.status} ${body}`,
    )
  }
  return response
}

async function assertWebSocket(port: number) {
  const socket = connect(port, "127.0.0.1")
  const result = new Promise<void>((resolve, reject) => {
    let response = ""
    const timer = setTimeout(() => reject(new Error("WebSocket upgrade timed out")), 5_000)
    socket.on("connect", () => {
      socket.write(
        [
          "GET /api/socket HTTP/1.1",
          `Host: ${hosts.web}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "",
          "",
        ].join("\r\n"),
      )
    })
    socket.on("data", (chunk) => {
      response += chunk.toString()
      if (!response.includes("\r\n\r\n")) return
      clearTimeout(timer)
      if (!response.startsWith("HTTP/1.1 101")) {
        reject(new Error(`WebSocket upgrade failed: ${response}`))
      } else resolve()
    })
    socket.on("error", reject)
  })
  try {
    await result
  } finally {
    socket.destroy()
  }
}

async function runBrowser(workspace: string, port: number, mode: "development" | "production") {
  await run(["bun", "run", "playwright", "test", "tests/nuxt/browser.playwright.ts"], root, {
    ...process.env,
    NUXT_MULTI_APP_TEST_URL: `http://${hosts.root}:${port}`,
    NUXT_MULTI_APP_TEST_PORT: String(port),
    NUXT_MULTI_APP_TEST_MODE: mode,
    NUXT_MULTI_APP_TEST_WORKSPACE: workspace,
    NUXT_MULTI_APP_TEST_OUTPUT: join(workspace, "contexts.jsonl"),
  })
}

/** A child in a nested checkout serves assets from the root's installation without allowing the entire root workspace. */
async function assertRootWorkspaceAssetServed(origin: string) {
  const rootWorkspace = await realpath(workspace)
  const asset = await request(
    origin,
    `/_nuxt/@fs${join(rootWorkspace, NESTED_CHECKOUT_ASSET)}`,
    hosts.web,
  )
  assert.equal(asset.status, 200, await asset.clone().text())
  assert.equal(await asset.text(), NESTED_CHECKOUT_ASSET)
  const manifest = await request(origin, `/_nuxt/@fs${rootWorkspace}/package.json`, hosts.web)
  assert.equal(manifest.status, 403, await manifest.clone().text())
}

async function assertBackpressure(origin: string) {
  const result = await request(origin, "/api/backpressure", hosts.root).then((response) =>
    response.json(),
  )
  assert(
    result.producedAtFirstRead < 64,
    "Dispatch consumed the complete stream before its caller requested it",
  )
  assert.equal(result.producedAfterComplete, 64)
}

/** Each application, and the root code mounted into the child, loads the version it resolves. */
async function assertPackageVersions(origin: string) {
  for (const [host, path, version] of [
    [hosts.root, "/api/versions", "2.0.0"],
    [hosts.web, "/api/versions/child", "1.0.0"],
    [hosts.web, "/api/versions/root", "2.0.0"],
  ] as const) {
    const response = await request(origin, path, host)
    assert.deepEqual(await response.json(), { version }, `${host}${path}`)
  }
}

/**
 * Prepare with a shared dependency that the root and the child install separately, so module setup
 * must fail before any child loads.
 */
async function assertSharedDependencyConflict(cwd: string) {
  const child = spawnOwned(["node", "node_modules/nuxt/bin/nuxt.mjs", "prepare", "root"], {
    cwd,
    env: {
      ...process.env,
      NUXT_TELEMETRY_DISABLED: "1",
      NUXT_MULTI_APP_TEST_SHARED: "conflict",
    },
    output: "pipe",
  })
  const [exitCode, ...output] = await within(
    Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]),
    120_000,
    "The conflicting prepare did not finish",
  )
  await assertGroupStopped(child, "The failed prepare left processes running")
  // oxlint-disable-next-line no-control-regex
  const text = output.join("\n").replace(/\x1b\[[0-9;]*m/g, "")
  assert.notEqual(exitCode, 0, "Module setup accepted separately installed shared dependencies")
  const dir = await realpath(cwd)
  assert(
    text.includes(
      [
        'version-probe in app "web"',
        `  root "root": ${join(dir, "root/node_modules/version-probe")}`,
        `  child "web": ${join(dir, "web/node_modules/version-probe")}`,
      ].join("\n"),
    ),
    text,
  )
  assert(!text.includes('vue in app "web"'), text)
}

/**
 * Build without the child's inline override: the root code mounted into the child imports another
 * version of a package than the child, so the version check must fail the build once and exit.
 */
async function assertExternalVersionConflict(cwd: string) {
  const child = spawnOwned(["node", "node_modules/nuxt/bin/nuxt.mjs", "build", "root"], {
    cwd,
    env: {
      ...process.env,
      NUXT_TELEMETRY_DISABLED: "1",
      NUXT_MULTI_APP_TEST_EXTERNALS: "conflict",
    },
    output: "pipe",
  })
  // A leftover process keeps the output streams open, so the deadline covers reading them too.
  const [exitCode, ...output] = await within(
    Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]),
    300_000,
    "The conflicting build did not finish",
  )
  await assertGroupStopped(child, "The failed build left processes running")
  // oxlint-disable-next-line no-control-regex
  const text = output.join("\n").replace(/\x1b\[[0-9;]*m/g, "")
  assert.notEqual(exitCode, 0, "The build accepted conflicting external package versions")
  assert.equal(
    text.split('App "web" bundles imports that resolve to different versions').length - 1,
    1,
    text,
  )
  assert(
    text.includes(
      [
        "version-probe",
        "  1.0.0",
        '    "version-probe" -> node_modules/version-probe/index.js',
        "      from server/api/versions/child.get.ts",
        "  2.0.0",
        '    "version-probe" -> [root] node_modules/version-probe/index.js',
        "      from [root] server/composition/versions.ts",
      ].join("\n"),
    ),
    text,
  )
}

async function assertProductionShutdown(origin: string, server: ReturnType<typeof Bun.spawn>) {
  const active = request(origin, "/api/dispatch/slow", hosts.root)
    .then((response) => response.text())
    .catch(() => undefined)
  await waitUntil(
    server,
    async () =>
      request(origin, "/api/dispatch/state", hosts.web)
        .then((response) => response.json())
        .then((state) => state.slowStarted > 0),
    "Active dispatch did not reach its owner",
    5_000,
  )
  const probe = request(origin, "/api/shutdown-probe", hosts.root).then((response) =>
    response.json(),
  )
  await Bun.sleep(100)
  server.kill("SIGTERM")
  await Bun.sleep(200)
  assert.equal(server.exitCode, null, "Production server did not drain an active dispatch")
  assert.deepEqual(await probe, { dispatchStatus: 503 })
  assert.equal(await server.exited, 0)
  await active
}

/** Closing after a failed first compilation releases the build without fixing its source. */
async function assertFailedCompilationShutdown() {
  const port = await unusedPort()
  const closeRequest = join(workspace, "failed-compilation.close")
  const brokenRoute = join(workspace, "startup/web/server/api/broken.get.ts")
  await mkdir(join(workspace, "startup/web/server/api"), { recursive: true })
  await writeFile(brokenRoute, "export default defineEventHandler(() => {\n")
  const child = spawnOwned(["node", "startup/close.mjs"], {
    cwd: workspace,
    env: {
      ...process.env,
      PORT: String(port),
      NUXT_TELEMETRY_DISABLED: "1",
      NUXT_MULTI_APP_TEST_CLOSE: closeRequest,
    },
  })
  try {
    await waitUntil(
      child,
      async () =>
        (await (await fetch(`http://127.0.0.1:${port}/ready`)).json()).apps.web === "failed",
      "Child did not report its first compilation error",
    )
    await writeFile(closeRequest, "")
    assert.equal(await within(child.exited, 15_000, "Closing after a failed compilation"), 0)
    await assertGroupStopped(child, "Failed compilation left processes running")
  } finally {
    if (groupRunning(child)) signalGroup(child, "SIGKILL")
    await child.exited
    await rm(brokenRoute, { force: true })
  }
}

/** Startup exceptions and worker exits fail held requests and recover on a fixed build. */
async function assertWorkerStartupFailure(failure: "error" | "exit-0" | "exit-1") {
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const plugin = join(workspace, "startup/web/server/plugins/failure.ts")
  const source = await readFile(plugin, "utf8")
  const requests = join(workspace, "failed-worker-requests.log")
  await writeFile(requests, "")
  const child = spawnOwned(
    ["node", "node_modules/nuxt/bin/nuxt.mjs", "dev", "startup/root", "--host", "127.0.0.1"],
    {
      cwd: workspace,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        NUXT_TELEMETRY_DISABLED: "1",
        NUXT_MULTI_APP_TEST_WORKER_FAILURE: failure,
        NUXT_MULTI_APP_TEST_REQUESTS: requests,
      },
    },
  )
  try {
    await waitUntil(
      child,
      async () => {
        // The CLI answers 503 with its own loading page until the root has loaded.
        const response = await fetch(`${origin}/ready`)
        return (
          response.status === 503 &&
          !!response.headers.get("content-type")?.startsWith("application/json")
        )
      },
      "Listener did not start",
    )
    const pending = fetch(`${origin}/probe/page`, { headers: { "x-test-client": "1" } })
    const failed = await within(pending, 30_000, `Request held for a crashed worker (${failure})`)
    assert.equal(failed.status, 500)
    assert.equal(await failed.text(), "Nuxt application web failed to start")
    assert.equal((await (await fetch(`${origin}/ready`)).json()).apps.web, "failed")
    assert.equal(await readFile(requests, "utf8"), "")

    await writeFile(plugin, "export default defineNitroPlugin(() => {})\n")
    await waitUntil(
      child,
      async () => (await fetch(`${origin}/ready`)).ok,
      "Fixed worker did not recover",
    )
    const recovered = await fetch(`${origin}/probe/page`, { headers: { "x-test-client": "1" } })
    assert.equal(recovered.status, 200)
    assert.equal(await recovered.text(), "wildcard:api")
  } finally {
    if (child.exitCode === null) child.kill("SIGINT")
    assert.equal(await within(child.exited, 15_000, "Failed worker fixture shutdown"), 0)
    await assertGroupStopped(child, "Failed worker fixture left processes running")
    await writeFile(plugin, source)
  }
}

/** Worker readiness neither executes application code nor blocks loading the next child. */
async function assertIndependentStartup(stopWhileStarting = false) {
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const barrier = join(workspace, stopWhileStarting ? "closing-worker" : "independent-worker")
  const requests = join(workspace, "startup-requests.log")
  await writeFile(requests, "")
  const child = spawnOwned(
    ["node", "node_modules/nuxt/bin/nuxt.mjs", "dev", "startup/root", "--host", "127.0.0.1"],
    {
      cwd: workspace,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        NUXT_TELEMETRY_DISABLED: "1",
        NUXT_MULTI_APP_TEST_WORKER_STARTUP_BARRIER: barrier,
        NUXT_MULTI_APP_TEST_REQUESTS: requests,
        NUXT_MULTI_APP_TEST_CLOSING_REQUEST: `${barrier}.request`,
      },
    },
  )
  let stopping = false
  try {
    await waitUntil(child, () => Bun.file(`${barrier}.waiting`).exists(), "Worker did not pause")
    await waitUntil(
      child,
      async () => (await fetch(`${origin}/api/backend`, { signal: AbortSignal.timeout(1_000) })).ok,
      "The second child did not start while the first worker was paused",
    )
    const readiness = await (await fetch(`${origin}/ready`)).json()
    assert.deepEqual(readiness.apps, { root: "ready", web: "starting", api: "ready" })
    const pending = fetch(`${origin}/probe/${stopWhileStarting ? "closing" : "page"}`, {
      headers: { "x-test-client": "1" },
    })
    if (stopWhileStarting) {
      // The CLI may close its public listener before the child can send the closing fallback.
      const settled = pending.catch((error: NodeJS.ErrnoException) => {
        assert.ok(
          ["ConnectionRefused", "ConnectionClosed", "ECONNRESET"].includes(error.code ?? ""),
        )
      })
      await waitUntil(
        child,
        () => Bun.file(`${barrier}.request`).exists(),
        "Request did not reach routing",
      )
      stopping = true
      child.kill("SIGINT")
      const response = await within(settled, 5_000, "Request held during shutdown")
      if (response) {
        assert.equal(response.status, 503)
        assert.equal(await response.text(), "Nuxt application web is closing")
      }
      assert.equal(await readFile(requests, "utf8"), "", "Shutdown ran application middleware")
      return
    }
    await writeFile(`${barrier}.release`, "")
    const page = await within(pending, 30_000, "Request held for the first worker")
    assert.equal(page.status, 200)
    assert.equal(await page.text(), "wildcard:api")
    assert.equal(
      await readFile(requests, "utf8"),
      "/probe/page\n",
      "Readiness ran application middleware",
    )

    const legacyPath = await fetch(`${origin}/__nuxt_multi_app/worker`, {
      headers: { "x-test-client": "1", "x-nuxt-multi-app-probe": "1" },
    })
    assert.equal(legacyPath.status, 200)
    assert.equal(
      await legacyPath.text(),
      "wildcard:api",
      "An internal probe reserved a public route",
    )
    const devFailure = await fetch(`${origin}/probe/page`)
    assert.equal(devFailure.status, 503)
    assert.equal(await devFailure.text(), "development middleware")
    const workerFailure = await fetch(`${origin}/probe/page`, {
      headers: { "x-test-client": "unavailable" },
    })
    assert.equal(workerFailure.status, 503)
    assert.equal(await workerFailure.text(), "worker middleware")
    assert.equal((await fetch(`${origin}/ready`)).status, 200)
    assert.equal(
      await readFile(requests, "utf8"),
      "/probe/page\n/__nuxt_multi_app/worker\n/probe/page\n",
    )
  } finally {
    await writeFile(`${barrier}.release`, "")
    if (!stopping && child.exitCode === null) child.kill("SIGINT")
    assert.equal(await within(child.exited, 15_000, "Startup fixture shutdown"), 0)
    await assertGroupStopped(child, "Startup fixture left processes running")
  }
}

async function checkServer(
  command: string[],
  cwd: string,
  mode: "development" | "production" | "portable",
) {
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const resolverOutput = join(workspace, `resolver-${mode}.log`)
  const childStartupBarrier = join(workspace, `child-startup-${mode}`)
  const childStartupWaiting = `${childStartupBarrier}.waiting`
  const childStartupRelease = `${childStartupBarrier}.release`
  const workerStartupBarrier = join(workspace, `worker-startup-${mode}`)
  const workerStartupWaiting = `${workerStartupBarrier}.waiting`
  const workerStartupRelease = `${workerStartupBarrier}.release`
  const compileProbe = join(cwd, "web/server/api/compile-probe.get.ts")
  const runtimeBase =
    mode === "production" ? "runtime-a.localhost" : mode === "portable" ? "runtime-b.localhost" : ""
  await Promise.all(
    [
      resolverOutput,
      childStartupWaiting,
      childStartupRelease,
      workerStartupWaiting,
      workerStartupRelease,
    ].map((path) => rm(path, { force: true })),
  )
  // The first development compilation of the child fails until the test fixes this route.
  if (mode === "development")
    await writeFile(compileProbe, "export default defineEventHandler(() => {\n")
  const env = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    NUXT_TELEMETRY_DISABLED: "1",
    NUXT_MULTI_APP_TEST: "1",
    NUXT_MULTI_APP_TEST_OUTPUT: join(workspace, "contexts.jsonl"),
    NUXT_MULTI_APP_TEST_RESOLVER_OUTPUT: resolverOutput,
    NUXT_MULTI_APP_TEST_BASE: runtimeBase,
    NUXT_MULTI_APP_TEST_CHILD_STARTUP_BARRIER: mode === "development" ? childStartupBarrier : "",
    NUXT_MULTI_APP_TEST_WORKER_STARTUP_BARRIER: mode === "development" ? workerStartupBarrier : "",
    // Development keeps every importer's package version without the production inline override.
    NUXT_MULTI_APP_TEST_EXTERNALS: mode === "development" ? "conflict" : "",
  }
  // Own the CLI's fork as well, so a failed browser test cannot leave watchers behind.
  const child = spawnOwned(command, { cwd, env })
  let stopped = false
  try {
    if (mode === "development") {
      await waitUntil(
        child,
        () => Bun.file(childStartupWaiting).exists(),
        "Mounted child did not reach its startup barrier",
      )
      await waitUntil(
        child,
        async () => (await request(origin, "/", hosts.root)).status === 200,
        "Listener owner did not become ready",
      )
      // Requests to a loading application are held rather than answered with a fallback.
      const startingDispatch = request(origin, "/api/dispatch", hosts.root)
      const startingPage = request(origin, "/", hosts.web)
      const early = await Promise.race([
        ...[startingDispatch, startingPage].map((response) => response.then(() => "answered")),
        Bun.sleep(500).then(() => "pending"),
      ])
      assert.equal(early, "pending", "A loading application answered before it finished loading")
      await writeFile(childStartupRelease, "")
      // A failed first compilation answers the held requests with the failure instead of leaving them waiting.
      const failed = await within(
        Promise.all([startingDispatch, startingPage]),
        60_000,
        "Requests held during startup",
      )
      for (const response of failed) {
        assert.equal(
          response.status,
          500,
          "A failed first compilation did not answer held requests",
        )
        assert.equal(response.headers.get("x-nuxt-multi-app-test-fallback"), "failed")
      }
      // Fixing the sources resumes loading, and requests wait for the worker, not only for the build.
      // Rewrite the fix until it is picked up: the watcher may not observe a change made right after the failure.
      let fixes = 0
      let fixedAt = 0
      await waitUntil(
        child,
        async () => {
          if (await Bun.file(workerStartupWaiting).exists()) return true
          if (Date.now() - fixedAt >= 2_000) {
            await writeFile(
              compileProbe,
              `export default defineEventHandler(() => "compiled ${++fixes}")\n`,
            )
            fixedAt = Date.now()
          }
          return false
        },
        "Mounted child did not reach its worker startup barrier",
      )
      const workerDispatch = request(origin, "/api/dispatch", hosts.root)
      const workerPage = request(origin, "/", hosts.web)
      const answeredBeforeWorker = await Promise.race([
        ...[workerDispatch, workerPage].map((response) => response.then(() => "answered")),
        // Longer than Nitro waits for a worker before answering 503 by itself.
        Bun.sleep(7_000).then(() => "pending"),
      ])
      assert.equal(
        answeredBeforeWorker,
        "pending",
        "A request was answered before the worker initialized",
      )
      await writeFile(workerStartupRelease, "")
      const [dispatchAfterStart, pageAfterStart] = await Promise.all([workerDispatch, workerPage])
      assert.equal(
        dispatchAfterStart.status,
        200,
        "Dispatch held during startup did not reach its target",
      )
      assert.equal((await dispatchAfterStart.json()).app, "web")
      assert.equal(
        pageAfterStart.status,
        200,
        "Request held during startup did not reach its target",
      )
    }
    await waitUntilReady(origin, child)
    assert.deepEqual((await readFile(resolverOutput, "utf8")).trim().split("\n"), [
      "import",
      "initialize",
    ])
    if (runtimeBase) {
      const otherBase = mode === "production" ? "runtime-b.localhost" : "runtime-a.localhost"
      await assertResponse(origin, "/", runtimeBase, 200, "ROOT_HMR_0")
      await assertResponse(origin, "/", otherBase, 404, "No Nuxt application")
    }
    await assertResponse(origin, "/", hosts.root, 200, "ROOT_HMR_0")
    await assertResponse(origin, "/", hosts.web, 200, [
      "WEB_HMR_0",
      "web-auto-import",
      "child-component",
      "child-only-props",
      "ISOLATED_COMPONENT",
    ])
    for (const path of ["/api/owner", "/api/dispatch"]) {
      const response = await request(origin, path, hosts.root)
      assert.equal(response.status, 200)
      assert.equal((await response.json()).app, "web")
    }
    const unmatched = await assertResponse(
      origin,
      "/",
      "unknown.localhost",
      404,
      "No Nuxt application",
    )
    assert.equal(unmatched.headers.get("x-nuxt-multi-app-test-fallback"), "unmatched")
    await assertWebSocket(port)
    await assertBackpressure(origin)
    await assertPackageVersions(origin)
    if (mode === "development") await assertRootWorkspaceAssetServed(origin)
    if (mode !== "portable") await runBrowser(workspace, port, mode)

    if (mode === "production") {
      await assertProductionShutdown(origin, child)
      stopped = true
    } else {
      const snapshots = mode === "development" ? await readViteSnapshots(workspace) : []
      child.kill(mode === "development" ? "SIGINT" : "SIGTERM")
      assert.equal(await child.exited, 0)
      stopped = true
      await assertIpcStopped(snapshots)
    }
  } finally {
    if (mode === "development") {
      await writeFile(childStartupRelease, "").catch(() => undefined)
      await writeFile(workerStartupRelease, "").catch(() => undefined)
    }
    if (!stopped && child.exitCode === null) {
      signalGroup(child, "SIGKILL")
      await child.exited
    }
  }
}

async function assertRestartableDev(cwd: string) {
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const child = Bun.spawn(
    ["node", "node_modules/nuxt/bin/nuxt.mjs", "dev", "root", "--host", "127.0.0.1"],
    {
      cwd,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        NUXT_TELEMETRY_DISABLED: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    },
  )
  try {
    await waitUntilReady(origin, child)
    await assertStandaloneChildRuns(origin, child)
  } finally {
    const snapshots = await readViteSnapshots(workspace)
    child.kill("SIGINT")
    assert.equal(await child.exited, 0)
    await assertIpcStopped(snapshots)
  }
}

async function assertIpcStopped(snapshots: { socketPath: string }[]) {
  // Listhen exits directly on SIGINT, so stale socket files may remain after all listeners die.
  // Full Nuxt restart must also unlink them; the browser scenario checks that stronger contract.
  for (const { socketPath } of snapshots) {
    const socket = connect(socketPath)
    try {
      await assert.rejects(
        once(socket, "connect"),
        (error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ECONNREFUSED",
      )
    } finally {
      socket.destroy()
    }
  }
}

/** Compile every published declaration file, so none can reference an unpublished source module. */
async function assertPackageDeclarations() {
  const packageDir = join(workspace, "node_modules/nuxt-multi-app/dist")
  const files = (await readdir(packageDir, { recursive: true }))
    .filter((file) => /\.d\.m?ts$/.test(file))
    .map((file) => join(packageDir, file))
  const program = ts.createProgram({
    rootNames: files,
    options: {
      noEmit: true,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ESNext,
      types: ["node"],
    },
  })
  assert.deepEqual(
    ts
      .getPreEmitDiagnostics(program)
      .filter((diagnostic) => diagnostic.file?.fileName.startsWith(packageDir))
      .map(
        (diagnostic) =>
          `${diagnostic.file!.fileName}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`,
      ),
    [],
  )
}

async function assertTypeProfiles() {
  const probe = join(workspace, "web/app/type-profile-probe.ts")
  await writeFile(
    probe,
    'import { useNuxtApp } from "#app"\nconst marker: "mounted" = useNuxtApp().$mountedOnly\nvoid marker\n',
  )
  try {
    const standalone = diagnosticsFor(probe, join(workspace, "web/.nuxt/tsconfig.app.json"))
    const mounted = diagnosticsFor(
      probe,
      join(await mountedWebBuildDir(workspace), "tsconfig.app.json"),
    )
    assert(
      standalone.length > 0,
      "Standalone profile unexpectedly received the mount-only plugin type",
    )
    assert.deepEqual(
      mounted.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")),
      [],
    )
  } finally {
    await rm(probe)
  }
}

async function assertProjectModuleTypeProfile() {
  const config = join(workspace, "root/.nuxt/tsconfig.node.json")
  for (const name of ["resolver.ts", "fallback.ts"]) {
    const diagnostics = diagnosticsFor(join(workspace, "root", name), config)
    assert.deepEqual(
      diagnostics.map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      ),
      [],
    )
  }

  const appIdTypeTest = join(workspace, "root/server/app-ids.type-test.ts")
  const appIdDiagnostics = diagnosticsFor(
    appIdTypeTest,
    join(workspace, "root/.nuxt/tsconfig.server.json"),
  )
  assert.deepEqual(
    appIdDiagnostics.map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    ),
    [],
  )

  const diagnosticProbe = join(workspace, "root/server/app-id-diagnostic.type-test.ts")
  await writeFile(
    diagnosticProbe,
    'import type { NuxtMultiAppRequestContext } from "nuxt-multi-app/runtime"\ndeclare const context: NuxtMultiAppRequestContext\ncontext.dispatch("website", new Request("http://internal"))\n',
  )
  try {
    const diagnostics = diagnosticsFor(
      diagnosticProbe,
      join(workspace, "root/.nuxt/tsconfig.server.json"),
    )
    assert.equal(diagnostics.length, 1)
    assert.match(
      ts.flattenDiagnosticMessageText(diagnostics[0]!.messageText, "\n"),
      /parameter of type '"root" \| "web"'/,
    )
  } finally {
    await rm(diagnosticProbe)
  }
}

async function assertResolverStartupFailure(command: string[], cwd: string) {
  const child = Bun.spawn(command, {
    cwd,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(await unusedPort()),
      NUXT_TELEMETRY_DISABLED: "1",
      NUXT_MULTI_APP_TEST_RESOLVER_FAIL: "1",
    },
    stdout: "ignore",
    stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000)
  const exitCode = await child.exited
  clearTimeout(timeout)
  assert.notEqual(exitCode, 0, "Server accepted a failing resolver factory")
  assert.match(await stderr, /resolver in routing rule 2 initialization failed/)
}

/** A preload that evaluates an application bundle before the production entry fails startup. */
async function assertEarlyBundleEvaluation(cwd: string) {
  const child = Bun.spawn(
    ["node", "--import", "./output/apps/web/server/index.mjs", "output/server/index.mjs"],
    {
      cwd,
      env: { ...process.env, HOST: "127.0.0.1", PORT: String(await unusedPort()) },
      stdout: "ignore",
      stderr: "pipe",
    },
  )
  const stderr = new Response(child.stderr).text()
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000)
  const exitCode = await child.exited
  clearTimeout(timeout)
  assert.notEqual(exitCode, 0, "Server started with an application bundle evaluated early")
  assert.match(
    await stderr,
    /the Nitro bundle of web was evaluated before the production entry installed its runtime/,
  )
}

/** The entry and project modules follow the root's `nitro.minify` and hidden `nitro.sourceMap`. */
async function assertMinifiedEntry(cwd: string) {
  const dir = join(cwd, "root/.output/server")
  const files = (await readdir(dir)).filter((file) => file.endsWith(".mjs"))
  assert.deepEqual(files.sort(), ["fallback.mjs", "index.mjs", "resolver-2.mjs"])
  for (const file of files) {
    const code = await readFile(join(dir, file), "utf8")
    // Unminified esbuild output indents code and labels each module with a path comment.
    assert.doesNotMatch(code, /^(\/\/ |[ \t])/m, `${file} is not minified`)
    assert.doesNotMatch(code, /sourceMappingURL/, `${file} references its hidden source map`)
    const map = JSON.parse(await readFile(join(dir, `${file}.map`), "utf8"))
    assert.equal(map.sourcesContent, undefined, `${file}.map embeds sources`)
  }
}

/** The build prerenders a mounted child's route that dispatches to itself and to another app. */
async function assertPrerenderedDispatch(cwd: string) {
  const output = await readFile(join(cwd, "root/.output/apps/web/public/prerendered.json"), "utf8")
  assert.deepEqual(JSON.parse(output), {
    app: "web",
    self: { app: "web", owner: true },
    other:
      "nuxt-multi-app: web cannot dispatch to root while prerendering; other applications do not run during the build",
  })
}

async function assertStaticProductionRouting(cwd: string) {
  const manifestPath = join(cwd, "output/server/multi-app.json")
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  manifest.routing = manifest.routing.filter((rule: object) => !("resolver" in rule))
  manifest.fallback = null
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const child = Bun.spawn(["node", "output/server/index.mjs"], {
    cwd,
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) },
    stdout: "pipe",
    stderr: "inherit",
  })
  const stdout = new Response(child.stdout).text()
  try {
    await waitUntilReady(origin, child)
    await assertResponse(origin, "/", hosts.root, 200, "ROOT_HMR_0")
    await assertResponse(origin, "/", hosts.web, 200, "WEB_HMR_0")
    const pathResponse = await request(origin, "/api/owner", hosts.root)
    assert.equal(pathResponse.status, 200)
    assert.equal((await pathResponse.json()).app, "web")
    const unmatched = await assertResponse(
      origin,
      "/",
      "unknown.localhost",
      404,
      "No Nuxt application",
    )
    assert.equal(unmatched.headers.get("x-nuxt-multi-app-test-fallback"), null)
  } finally {
    child.kill("SIGTERM")
    assert.equal(await child.exited, 0)
  }
  assert.match(await stdout, /\[nuxt-multi-app] routing: 3 ordered rules/)
}

async function assertNuxtPreview(cwd: string) {
  const port = await unusedPort()
  const origin = `http://127.0.0.1:${port}`
  const child = spawnOwned(
    ["node", "node_modules/nuxt/bin/nuxt.mjs", "preview", "root", "--port", String(port)],
    { cwd, env: { ...process.env, HOST: "127.0.0.1", NUXT_TELEMETRY_DISABLED: "1" } },
  )
  try {
    await waitUntilReady(origin, child)
    await assertResponse(origin, "/", hosts.root, 200, "ROOT_HMR_0")
  } finally {
    if (child.exitCode === null) {
      signalGroup(child, "SIGTERM")
      await child.exited
    }
  }
}

function diagnosticsFor(file: string, configPath: string) {
  const config = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
      },
    },
  )
  if (!config) throw new Error(`Unable to parse ${configPath}`)
  assert(config.fileNames.includes(file), `${configPath} does not include the application probe`)
  const program = ts.createProgram({ rootNames: config.fileNames, options: config.options })
  return ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.file?.fileName === file)
}

try {
  const archive = join(workspace, "nuxt-multi-app.tgz")
  await run(["bun", "pm", "pack", "--ignore-scripts", "--quiet", "--filename", archive], root)
  await cp(fixture, workspace, { recursive: true })
  await writeFile(
    join(workspace, "package.json"),
    JSON.stringify(
      {
        name: "nuxt-multi-app-consumer",
        private: true,
        type: "module",
        dependencies: {
          nuxt: nuxtVersion,
          "nuxt-multi-app": `file:${archive}`,
        },
        // The package declares `@types/node` as an optional peer, so a consumer supplies the Node
        // typings its own application sources rely on, matching the Node major the tests run on.
        devDependencies: {
          "@types/node": "^24",
          typescript: "5.9.3",
          "vue-tsc": "3.3.11",
        },
      },
      null,
      2,
    ),
  )
  await run(["bun", "install", "--ignore-scripts"], workspace)
  await installChildOnlyDependency()
  await installVersionProbes()
  await installNestedCheckoutAsset()
  await run(["bun", "run", "nuxt", "prepare", "web"], workspace)
  // Preparing types does not build bundles, so conflicting package versions do not stop it.
  await run(["bun", "run", "nuxt", "prepare", "root"], workspace, {
    ...process.env,
    NUXT_MULTI_APP_TEST_EXTERNALS: "conflict",
  })
  await assertSharedDependencyConflict(workspace)
  const typecheckConfig = join(workspace, "root/.nuxt/tsconfig.multi-app.json")
  const typecheckSolution = JSON.parse(await readFile(typecheckConfig, "utf8"))
  const webBuildDir = await mountedWebBuildDir(workspace)
  // The solution lives in the root build directory, while the mounted child's projects live in the
  // child's own tree; compare resolved files so the check does not depend on symlinked temp paths.
  assert.deepEqual(
    await Promise.all(
      typecheckSolution.references.map(({ path }: { path: string }) =>
        realpath(resolve(workspace, "root/.nuxt", path)),
      ),
    ),
    await Promise.all(
      [join(workspace, "root/.nuxt"), webBuildDir].flatMap((buildDir) =>
        ["app", "server", "shared", "node"].map((project) =>
          realpath(join(buildDir, `tsconfig.${project}.json`)),
        ),
      ),
    ),
  )
  await run(["bun", "run", "vue-tsc", "-b", "--noEmit", typecheckConfig], workspace)
  await assertPackageDeclarations()
  await assertTypeProfiles()
  await assertProjectModuleTypeProfile()
  await removeStandaloneChildProjects()
  await assertResolverStartupFailure(
    ["node", "node_modules/nuxt/bin/nuxt.mjs", "dev", "root", "--host", "127.0.0.1"],
    workspace,
  )
  await assertFailedCompilationShutdown()
  for (const failure of ["error", "exit-0", "exit-1"] as const) {
    await assertWorkerStartupFailure(failure)
  }
  await assertIndependentStartup()
  await assertIndependentStartup(true)
  await checkServer(
    ["node", "node_modules/nuxt/bin/nuxt.mjs", "dev", "root", "--host", "127.0.0.1"],
    workspace,
    "development",
  )
  // Restore HMR/reload edits only after the dev process has stopped, before the fresh start and build.
  await cp(fixture, workspace, { recursive: true })
  for (const app of ["root", "web"]) {
    await rm(join(workspace, app, "app/plugins/overlap-probe.ts"))
  }
  await assertRestartableDev(workspace)
  // The restart check runs the child's standalone `prepare`, which generates the projects again.
  await removeStandaloneChildProjects()
  await run(["bun", "run", "nuxt", "build", "root"], workspace)
  const manifest = JSON.parse(
    await readFile(join(workspace, "root/.output/server/multi-app.json"), "utf8"),
  )
  assert.deepEqual(
    manifest.apps.map((app: { id: string; entry: string }) => [app.id, app.entry]),
    [
      ["root", "../apps/root/server/index.mjs"],
      ["web", "../apps/web/server/index.mjs"],
    ],
  )
  const rootEntry = await readFile(
    join(workspace, "root/.output/apps/root/server/index.mjs"),
    "utf8",
  )
  assert.match(rootEntry, /import "\.\/late-nitro-output\.mjs"/)
  const productionEntry = await readFile(join(workspace, "root/.output/server/index.mjs"), "utf8")
  assert.doesNotMatch(productionEntry, /late-nitro-output/)
  await assertMinifiedEntry(workspace)
  const nitro = JSON.parse(await readFile(join(workspace, "root/.output/nitro.json"), "utf8"))
  assert.equal(nitro.commands.preview, "node ./server/index.mjs")
  await assertPrerenderedDispatch(workspace)
  await assertNuxtPreview(workspace)
  await checkServer(["node", "root/.output/server/index.mjs"], workspace, "production")
  await cp(join(workspace, "root/.output"), join(portable, "output"), { recursive: true })
  await checkServer(["node", "output/server/index.mjs"], portable, "portable")
  await assertResolverStartupFailure(["node", "output/server/index.mjs"], portable)
  await assertEarlyBundleEvaluation(portable)
  await assertStaticProductionRouting(portable)
  await assertExternalVersionConflict(workspace)
} finally {
  await stopOwnedProcesses()
  await rm(workspace, { recursive: true, force: true })
  await rm(portable, { recursive: true, force: true })
}

/**
 * Install a package that only the child can resolve, as when the root and the child are installed
 * separately. Nuxt keeps bare specifiers of the child's declared dependencies in its generated
 * declarations, and the Vue compiler follows them when a child component declares props with an
 * auto-imported type.
 */
async function installChildOnlyDependency() {
  const packageDir = join(workspace, "web/node_modules/child-only-dependency")
  await mkdir(packageDir, { recursive: true })
  await writeFile(
    join(packageDir, "package.json"),
    '{"name":"child-only-dependency","main":"index.js","types":"index.d.ts"}',
  )
  await writeFile(join(packageDir, "index.js"), "")
  await writeFile(
    join(packageDir, "index.d.ts"),
    "export interface ChildOnlyProps {\n  label: string\n}\n",
  )
}

/**
 * Install separate versions of one package for the root and the child, as when they are installed
 * separately; the root also mounts code into the child that imports its own version.
 */
async function installVersionProbes() {
  for (const [app, version] of [
    ["root", "2.0.0"],
    ["web", "1.0.0"],
  ] as const) {
    const packageDir = join(workspace, app, "node_modules/version-probe")
    await mkdir(packageDir, { recursive: true })
    await writeFile(
      join(packageDir, "package.json"),
      JSON.stringify({ name: "version-probe", version, type: "module", exports: "./index.js" }),
    )
    await writeFile(
      join(packageDir, "index.js"),
      `export const version = ${JSON.stringify(version)}\n`,
    )
    await writeFile(join(packageDir, "index.d.ts"), "export declare const version: string\n")
  }
}

/**
 * Turn the child into a nested checkout of another repository, which Nuxt treats as a separate
 * workspace, and install a package with a static file only in the root's workspace.
 */
async function installNestedCheckoutAsset() {
  await mkdir(join(workspace, "web/.git"), { recursive: true })
  await writeFile(join(workspace, "web/.git/config"), "")
  const asset = join(workspace, NESTED_CHECKOUT_ASSET)
  await mkdir(dirname(asset), { recursive: true })
  await writeFile(asset, NESTED_CHECKOUT_ASSET)
}

/**
 * Remove the standalone projects that the child's `tsconfig.json` references, so the composition
 * compiles the child's TypeScript and Vue components without them.
 */
async function removeStandaloneChildProjects() {
  for (const project of ["app", "server", "shared", "node"]) {
    await rm(join(workspace, `web/.nuxt/tsconfig.${project}.json`))
  }
}

/**
 * A standalone `prepare` and `build` of the child clear its own build directory; the running
 * composition must keep serving the mounted child and keep picking up its source changes.
 */
async function assertStandaloneChildRuns(origin: string, server: ReturnType<typeof Bun.spawn>) {
  await run(["bun", "run", "nuxt", "prepare", "web"], workspace)
  await run(["bun", "run", "nuxt", "build", "web"], workspace)
  await assertResponse(origin, "/", hosts.web, 200, "WEB_HMR_0")

  const page = join(workspace, "web/app/app.vue")
  const source = await readFile(page, "utf8")
  await writeFile(page, source.replace("WEB_HMR_0", "WEB_HMR_STANDALONE"))
  try {
    await waitUntil(
      server,
      async () =>
        (await (await request(origin, "/", hosts.web)).text()).includes("WEB_HMR_STANDALONE"),
      "Mounted child stopped reloading after a standalone build",
    )
  } finally {
    await writeFile(page, source)
  }
}
