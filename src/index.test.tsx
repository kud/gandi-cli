import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it, expect, beforeAll, afterAll } from "vitest"

// These run the real entry point in a child process, because the exit code and
// the stdout/stderr split are what scripts rely on. A preload replaces fetch, so
// the API is never reached; each request is logged to file descriptor 3. Only
// data: URLs pass through: Ink's layout engine loads its WebAssembly that way.
const entry = fileURLToPath(new URL("./index.tsx", import.meta.url))

const mockFetch = (status: number, body: unknown) =>
  "data:text/javascript," +
  encodeURIComponent(`
    import { writeSync } from "node:fs"
    const { fetch } = globalThis
    globalThis.fetch = async (url, options = {}) => {
      if (String(url).startsWith("data:")) return fetch(url, options)
      writeSync(3, [options.method ?? "GET", url, options.body ?? ""].join(" ").trim() + "\\n")
      return new Response(${JSON.stringify(JSON.stringify(body))}, { status: ${status} })
    }
  `)

let home: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "gandi-cli-"))
})
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

const gandi = (
  args: string[],
  { token = "test-token", status = 200, body = {} as unknown } = {},
) => {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--import", mockFetch(status, body), entry, ...args],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe", "pipe"],
      // An empty home and token: never read the developer's own configuration.
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        GANDI_API_KEY: token,
      },
    },
  )
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    requests: String(result.output[3] ?? "")
      .split("\n")
      .filter(Boolean),
  }
}

describe("--json without a token", { timeout: 30_000 }, () => {
  it.each([
    ["doctor"],
    ["domain list"],
    ["domain info example.com"],
    ["domain available example.com"],
    ["dns list example.com"],
    ["dns get example.com A www"],
    ["dns add example.com A www 192.0.2.1"],
    ["redirect list example.com"],
  ])("%s prints a JSON error", (command) => {
    const run = gandi([...command.split(" "), "--json"], { token: "" })
    expect(run.stderr).toBe('{"error":"No Gandi token found."}\n')
    expect(run.stdout).toBe("")
    expect(run.code).toBe(1)
    expect(run.requests).toEqual([])
  })
})

describe("redirect update", { timeout: 30_000 }, () => {
  const update = ["redirect", "update", "example.com", "www"]
  const message =
    "Nothing to update — pass a target URL, --type, --protocol, or --override"

  it("refuses to send an empty update", () => {
    const run = gandi(update)
    expect(run.requests).toEqual([])
    expect(run.stdout.replace(/\s+/g, " ")).toContain(message)
    expect(run.code).toBe(1)
  })

  it("refuses an empty update with --json", () => {
    const run = gandi([...update, "--json"])
    expect(run.requests).toEqual([])
    expect(JSON.parse(run.stderr)).toEqual({ error: message })
    expect(run.code).toBe(1)
  })

  it("still sends a real update", () => {
    const run = gandi([...update, "--type", "http302"])
    expect(run.requests).toEqual([
      'PATCH https://api.gandi.net/v5/domain/domains/example.com/webredirs/www.example.com {"type":"http302"}',
    ])
    expect(run.stdout).toContain("✔")
    expect(run.code).toBe(0)
  })
})

describe("dns get --json", { timeout: 30_000 }, () => {
  const get = ["dns", "get", "example.com", "A", "www", "--json"]

  it("reports a missing record as an error", () => {
    const run = gandi(get, { status: 404 })
    expect(run.stdout).toBe("")
    expect(JSON.parse(run.stderr)).toEqual({
      error: "No A record found for www on example.com.",
    })
    expect(run.code).toBe(1)
  })

  it("still prints a record that exists", () => {
    const record = {
      rrset_name: "www",
      rrset_type: "A",
      rrset_ttl: 600,
      rrset_values: ["192.0.2.1"],
    }
    const run = gandi(get, { body: record })
    expect(JSON.parse(run.stdout)).toEqual(record)
    expect(run.code).toBe(0)
  })
})

describe("domain autorenew", { timeout: 30_000 }, () => {
  const autorenew = (state: string, ...flags: string[]) =>
    gandi(["domain", "autorenew", "example.com", state, ...flags])

  it.each(["onn", "ON", "true"])("refuses %s before any request", (state) => {
    const message = `Invalid state "${state}" — use on or off`

    const run = autorenew(state)
    expect(run.requests).toEqual([])
    expect(run.stdout).toContain(message)
    expect(run.code).toBe(1)

    const json = autorenew(state, "--json")
    expect(json.requests).toEqual([])
    expect(JSON.parse(json.stderr)).toEqual({ error: message })
    expect(json.code).toBe(1)
  })

  it.each([
    ["on", true],
    ["off", false],
  ])("still accepts %s", (state, enabled) => {
    const run = autorenew(state)
    expect(run.requests).toEqual([
      `PATCH https://api.gandi.net/v5/domain/domains/example.com/autorenew {"enabled":${enabled}}`,
    ])
    expect(run.stdout).toContain(`Auto-renew ${state} for example.com`)
    expect(run.code).toBe(0)
  })
})
