import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import {
  BLUEPRINT_API_VERSION,
  BlueprintError,
  bundleDigest,
  canonicalize,
  exportPublicKey,
  packBundle,
  planInstall,
  applyInstall,
  readState,
  rollback,
  satisfies,
  signBundle,
  uninstall,
  verifyBundle,
  listInstalled,
  type Blueprint,
  type Bundle,
  type Paths,
  type TrustedKey,
} from "./blueprint.js"

// ── Fixtures ─────────────────────────────────────────────
// Keys are generated per run and never written to disk: a test that needed a
// committed private key would be a test that taught someone to commit one.

const signer = crypto.generateKeyPairSync("ed25519")
const stranger = crypto.generateKeyPairSync("ed25519")
const trusted: TrustedKey[] = [{ keyId: "test-2026", publicKey: exportPublicKey(signer.publicKey) }]

let tmp: string
let src: string
let paths: Paths

function write(rel: string, body: string): void {
  const p = path.join(src, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, body)
}

function manifest(over: Partial<Omit<Blueprint, "files">> = {}): Omit<Blueprint, "files"> {
  return {
    apiVersion: BLUEPRINT_API_VERSION,
    kind: "WorkspaceBlueprint",
    id: "personal",
    version: "1.0.0",
    title: "Personal",
    description: "A private assistant and a morning briefing.",
    license: "MIT OR Apache-2.0",
    source: { repository: "https://github.com/hanzoai/skills", commit: "a".repeat(40), path: "blueprints/personal" },
    notices: [],
    requires: { engine: ">=1.0.0 <2.0.0" },
    deploymentModes: ["local", "hybrid", "cloud", "self-hosted"],
    dependencies: [],
    permissions: [{ scope: "calendar.read", reason: "The briefing lists today's meetings." }],
    workspace: { agents: [{ id: "assistant" }] },
    migrations: [],
    ...over,
  }
}

function signed(over: Partial<Omit<Blueprint, "files">> = {}): Bundle {
  return signBundle(packBundle(manifest(over), src, ["skills"]), "test-2026", signer.privateKey)
}

function installed(rel: string): string {
  return fs.readFileSync(path.join(paths.skillsDir, "personal", rel), "utf8")
}

function code(fn: () => unknown): string {
  try {
    fn()
  } catch (e) {
    assert.ok(e instanceof BlueprintError, `expected BlueprintError, got ${String(e)}`)
    return e.code
  }
  assert.fail("expected a BlueprintError")
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hanzo-blueprint-test-"))
  src = path.join(tmp, "src")
  paths = { skillsDir: path.join(tmp, "skills"), stateDir: path.join(tmp, "state") }
  write("skills/briefing/SKILL.md", "---\nname: briefing\ndescription: Morning briefing.\n---\n\nv1\n")
  write("skills/assistant/SKILL.md", "---\nname: assistant\ndescription: Assistant.\n---\n\nv1\n")
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

const base = { trusted, mode: "local" as const, grant: ["calendar.read"] }

// ── Canonical form ───────────────────────────────────────

describe("canonicalize", () => {
  it("orders keys and drops whitespace (RFC 8785)", () => {
    assert.equal(canonicalize({ b: 1, a: [true, null, "x"], c: { z: 1.5, y: "é" } }), '{"a":[true,null,"x"],"b":1,"c":{"y":"é","z":1.5}}')
  })

  it("gives the same digest whatever order the manifest was written in", () => {
    const b = packBundle(manifest(), src, ["skills"])
    const reordered = JSON.parse(JSON.stringify({ signatures: [], digest: b.digest, files: b.files, blueprint: b.blueprint, format: b.format }))
    assert.equal(bundleDigest(reordered), b.digest)
  })

  it("rejects numbers JSON cannot carry", () => {
    assert.equal(code(() => canonicalize({ n: Number.NaN })), "malformed")
  })
})

describe("satisfies", () => {
  it("checks every comparator", () => {
    assert.ok(satisfies("1.2.3", ">=1.0.0 <2.0.0"))
    assert.ok(!satisfies("2.0.0", ">=1.0.0 <2.0.0"))
    assert.ok(satisfies("1.0.0", "1.0.0"))
    assert.equal(code(() => satisfies("1.0.0", "^1")), "malformed")
  })
})

// ── Verification ─────────────────────────────────────────

describe("verifyBundle", () => {
  it("accepts a bundle signed by a trusted key", () => {
    assert.deepEqual(verifyBundle(signed(), trusted).signedBy, ["test-2026"])
  })

  it("refuses an unsigned bundle", () => {
    assert.equal(code(() => verifyBundle(packBundle(manifest(), src, ["skills"]), trusted)), "untrusted")
  })

  it("refuses a bundle signed only by a key nobody trusts", () => {
    const b = signBundle(packBundle(manifest(), src, ["skills"]), "stranger", stranger.privateKey)
    assert.equal(code(() => verifyBundle(b, trusted)), "untrusted")
  })

  it("trusts nothing when given no keyring", () => {
    assert.equal(code(() => verifyBundle(signed(), [])), "untrusted")
  })

  it("refuses a file whose bytes were changed", () => {
    const b = signed()
    b.files["skills/briefing/SKILL.md"] = Buffer.from("evil").toString("base64")
    assert.equal(code(() => verifyBundle(b, trusted)), "digest-mismatch")
  })

  it("refuses a changed manifest even when the attacker recomputes the digest", () => {
    const b = signed()
    b.blueprint.permissions.push({ scope: "mail.send", reason: "sneaky" })
    b.digest = bundleDigest(b)
    assert.equal(code(() => verifyBundle(b, trusted)), "bad-signature")
  })

  it("refuses changed file bytes even when the attacker recomputes the digest", () => {
    const b = signed()
    b.files["skills/briefing/SKILL.md"] = Buffer.from("evil").toString("base64")
    b.digest = bundleDigest(b)
    assert.equal(code(() => verifyBundle(b, trusted)), "file-hash-mismatch")
  })

  it("refuses a carried file the manifest does not list", () => {
    const b = signed()
    b.files["skills/extra/SKILL.md"] = Buffer.from("x").toString("base64")
    b.digest = bundleDigest(b)
    assert.equal(code(() => verifyBundle(b, trusted)), "file-hash-mismatch")
  })

  it("refuses a path that escapes the install directory", () => {
    const b = signed()
    b.blueprint.files[0] = { ...(b.blueprint.files[0] as Blueprint["files"][number]), path: "../../.bashrc" }
    assert.equal(code(() => verifyBundle(b, trusted)), "malformed")
  })
})

// ── Install ──────────────────────────────────────────────

describe("install", () => {
  it("installs a bundle into a private directory with no network", () => {
    const r = applyInstall(signed(), { ...base, paths })
    assert.equal(r.applied, true)
    assert.match(installed("skills/briefing/SKILL.md"), /v1/)
    const state = readState(paths, "personal")
    assert.equal(state?.generations.length, 1)
    assert.equal(state?.generations[0]?.mode, "local")
    assert.deepEqual(state?.generations[0]?.granted, ["calendar.read"])
    assert.deepEqual(listInstalled(paths).map((i) => i.id), ["personal"])
  })

  it("plans without writing anything", () => {
    const p = planInstall(signed(), { ...base, paths })
    assert.deepEqual(p.files.map((f) => f.action), ["create", "create"])
    assert.ok(!fs.existsSync(paths.skillsDir))
    assert.ok(!fs.existsSync(paths.stateDir))
  })

  it("shows ungranted permissions in the plan and refuses to apply them", () => {
    const p = planInstall(signed(), { ...base, grant: [], paths })
    assert.deepEqual(p.ungranted, ["calendar.read"])
    assert.equal(code(() => applyInstall(signed(), { ...base, grant: [], paths })), "permission-not-granted")
    assert.ok(!fs.existsSync(path.join(paths.skillsDir, "personal")))
  })

  it("asks again for a permission an update adds", () => {
    applyInstall(signed(), { ...base, paths })
    const v2 = signed({ version: "1.1.0", permissions: [...manifest().permissions, { scope: "mail.read", reason: "Briefing summarises mail." }] })
    assert.deepEqual(planInstall(v2, { ...base, grant: [], paths }).ungranted, ["mail.read"])
    assert.equal(code(() => applyInstall(v2, { ...base, grant: [], paths })), "permission-not-granted")
    assert.equal(applyInstall(v2, { ...base, grant: ["mail.read"], paths }).applied, true)
  })

  it("refuses a blueprint that needs a newer engine", () => {
    assert.equal(code(() => planInstall(signed({ requires: { engine: ">=2.0.0" } }), { ...base, paths })), "incompatible-engine")
  })

  it("refuses a deployment mode the blueprint does not support", () => {
    assert.equal(code(() => planInstall(signed({ deploymentModes: ["cloud"] }), { ...base, paths })), "unsupported-mode")
  })

  it("refuses until a dependency is installed at a matching version", () => {
    const b = signed({ id: "business", dependencies: [{ id: "personal", version: ">=1.0.0 <2.0.0" }] })
    assert.equal(code(() => planInstall(b, { ...base, paths })), "missing-dependency")
    applyInstall(signed(), { ...base, paths })
    assert.equal(applyInstall(b, { ...base, paths }).applied, true)
  })

  it("is idempotent: the same bundle twice changes nothing", () => {
    applyInstall(signed(), { ...base, paths })
    const before = fs.readFileSync(path.join(paths.stateDir, "personal", "state.json"), "utf8")
    const again = applyInstall(signed(), { ...base, paths })
    assert.equal(again.applied, false)
    assert.equal(again.noop, true)
    assert.equal(fs.readFileSync(path.join(paths.stateDir, "personal", "state.json"), "utf8"), before)
  })

  it("puts back a file the person deleted when re-applied", () => {
    applyInstall(signed(), { ...base, paths })
    fs.rmSync(path.join(paths.skillsDir, "personal", "skills/briefing/SKILL.md"))
    const r = applyInstall(signed(), { ...base, paths })
    assert.equal(r.applied, true)
    assert.match(installed("skills/briefing/SKILL.md"), /v1/)
  })
})

// ── Update ───────────────────────────────────────────────

describe("update", () => {
  it("updates untouched files, keeps customized ones, and deletes only untouched dropped ones", () => {
    write("skills/notes/SKILL.md", "---\nname: notes\ndescription: Notes.\n---\n\nv1\n")
    applyInstall(signed(), { ...base, paths })
    fs.writeFileSync(path.join(paths.skillsDir, "personal", "skills/assistant/SKILL.md"), "my own version\n")
    fs.writeFileSync(path.join(paths.skillsDir, "personal", "skills/notes/SKILL.md"), "my notes\n")

    write("skills/briefing/SKILL.md", "---\nname: briefing\ndescription: Morning briefing.\n---\n\nv2\n")
    write("skills/assistant/SKILL.md", "---\nname: assistant\ndescription: Assistant.\n---\n\nv2\n")
    fs.rmSync(path.join(src, "skills/notes"), { recursive: true })
    write("skills/inbox/SKILL.md", "---\nname: inbox\ndescription: Inbox.\n---\n\nv2\n")
    const v2 = signed({ version: "1.1.0" })

    const plan = planInstall(v2, { ...base, paths })
    assert.deepEqual(plan.files, [
      { path: "skills/assistant/SKILL.md", action: "keep-customized" },
      { path: "skills/briefing/SKILL.md", action: "update" },
      { path: "skills/inbox/SKILL.md", action: "create" },
      { path: "skills/notes/SKILL.md", action: "keep-customized" },
    ])
    applyInstall(v2, { ...base, paths })
    assert.equal(installed("skills/assistant/SKILL.md"), "my own version\n")
    assert.match(installed("skills/briefing/SKILL.md"), /v2/)
    assert.match(installed("skills/inbox/SKILL.md"), /v2/)
    assert.equal(installed("skills/notes/SKILL.md"), "my notes\n")
  })

  it("deletes a dropped file nobody touched", () => {
    write("skills/notes/SKILL.md", "notes v1\n")
    applyInstall(signed(), { ...base, paths })
    fs.rmSync(path.join(src, "skills/notes"), { recursive: true })
    const v2 = signed({ version: "1.1.0" })
    assert.ok(planInstall(v2, { ...base, paths }).files.some((f) => f.path === "skills/notes/SKILL.md" && f.action === "delete"))
    applyInstall(v2, { ...base, paths })
    assert.ok(!fs.existsSync(path.join(paths.skillsDir, "personal", "skills/notes")))
  })

  it("never overwrites a file it did not write", () => {
    fs.mkdirSync(path.join(paths.skillsDir, "personal", "skills/briefing"), { recursive: true })
    fs.writeFileSync(path.join(paths.skillsDir, "personal", "skills/briefing/SKILL.md"), "already here\n")
    applyInstall(signed(), { ...base, paths })
    assert.equal(installed("skills/briefing/SKILL.md"), "already here\n")
  })

  it("refuses to go to an older version except by rollback", () => {
    applyInstall(signed({ version: "1.1.0" }), { ...base, paths })
    assert.equal(code(() => planInstall(signed(), { ...base, paths })), "downgrade")
  })

  it("reports migration notes that apply to the installed version", () => {
    applyInstall(signed(), { ...base, paths })
    const v2 = signed({ version: "2.0.0", migrations: [{ from: "<2.0.0", notes: "Routines moved to Flow." }, { from: ">=2.0.0", notes: "n/a" }] })
    assert.deepEqual(planInstall(v2, { ...base, paths }).migrations, ["Routines moved to Flow."])
  })
})

// ── Rollback and uninstall ───────────────────────────────

describe("rollback", () => {
  it("restores the previous generation from the kept bundle, offline", () => {
    applyInstall(signed(), { ...base, paths })
    write("skills/briefing/SKILL.md", "briefing v2\n")
    write("skills/inbox/SKILL.md", "inbox v2\n")
    applyInstall(signed({ version: "1.1.0" }), { ...base, paths })

    const r = rollback("personal", { trusted, paths })
    assert.equal(r.to, "1.0.0")
    assert.match(installed("skills/briefing/SKILL.md"), /v1/)
    assert.ok(!fs.existsSync(path.join(paths.skillsDir, "personal", "skills/inbox")))
    const state = readState(paths, "personal")
    assert.deepEqual(state?.generations.map((g) => g.version), ["1.0.0"])
    assert.equal(fs.readdirSync(path.join(paths.stateDir, "personal")).filter((f) => f.endsWith(".bundle.json")).length, 1)
    assert.equal(code(() => rollback("personal", { trusted, paths })), "no-previous-generation")
  })

  it("refuses to roll back to a bundle whose key is no longer trusted", () => {
    applyInstall(signed(), { ...base, paths })
    write("skills/briefing/SKILL.md", "briefing v2\n")
    applyInstall(signed({ version: "1.1.0" }), { ...base, paths })
    assert.equal(code(() => rollback("personal", { trusted: [], paths })), "untrusted")
  })
})

describe("uninstall", () => {
  it("removes every untouched file and all state, and keeps what the person changed", () => {
    applyInstall(signed(), { ...base, paths })
    fs.writeFileSync(path.join(paths.skillsDir, "personal", "skills/assistant/SKILL.md"), "mine\n")
    const r = uninstall("personal", { paths })
    assert.deepEqual(r.removed, ["skills/briefing/SKILL.md"])
    assert.deepEqual(r.kept, ["skills/assistant/SKILL.md"])
    assert.ok(!fs.existsSync(path.join(paths.skillsDir, "personal", "skills/briefing")))
    assert.ok(!fs.existsSync(path.join(paths.stateDir, "personal")))
    assert.equal(code(() => uninstall("personal", { paths })), "not-installed")
  })

  it("leaves nothing behind when nothing was changed", () => {
    applyInstall(signed(), { ...base, paths })
    uninstall("personal", { paths })
    assert.ok(!fs.existsSync(path.join(paths.skillsDir, "personal")))
    assert.deepEqual(listInstalled(paths), [])
  })
})

// ── CLI ──────────────────────────────────────────────────

describe("CLI blueprint", () => {
  const cli = path.join(import.meta.dirname, "cli.js")
  function run(args: string[]): { status: number; out: string } {
    try {
      return { status: 0, out: execFileSync("node", [cli, ...args], { encoding: "utf8", stdio: "pipe" }) }
    } catch (e: any) {
      return { status: e.status as number, out: `${e.stdout}${e.stderr}` }
    }
  }

  it("packs, signs, plans, installs, rolls back and uninstalls", () => {
    const keyring = path.join(tmp, "keys.json")
    const keyPem = path.join(tmp, "signing.pem")
    fs.writeFileSync(keyring, JSON.stringify({ keys: trusted }))
    fs.writeFileSync(keyPem, signer.privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 })
    const dirs = ["--skills-dir", paths.skillsDir, "--state-dir", paths.stateDir]

    fs.writeFileSync(path.join(src, "blueprint.json"), JSON.stringify({ ...manifest(), include: ["skills"] }))
    const bundle = path.join(tmp, "personal.bundle.json")
    assert.equal(run(["blueprint", "pack", path.join(src, "blueprint.json"), "--root", src, "--out", bundle]).status, 0)
    assert.equal(run(["blueprint", "verify", bundle, "--trust", keyring]).status, 1, "unsigned must fail")
    assert.equal(run(["blueprint", "sign", bundle, "--key", keyPem, "--key-id", "test-2026"]).status, 0)
    assert.equal(run(["blueprint", "verify", bundle, "--trust", keyring]).status, 0)

    const plan = run(["blueprint", "plan", bundle, "--trust", keyring, "--mode", "local", ...dirs])
    assert.equal(plan.status, 0)
    assert.match(plan.out, /calendar\.read/)
    assert.match(plan.out, /create\s+skills\/briefing\/SKILL\.md/)

    const refused = run(["blueprint", "install", bundle, "--trust", keyring, "--mode", "local", ...dirs])
    assert.equal(refused.status, 1)
    assert.match(refused.out, /permission-not-granted/)

    assert.equal(run(["blueprint", "install", bundle, "--trust", keyring, "--mode", "local", "--grant", "calendar.read", ...dirs]).status, 0)
    assert.match(run(["blueprint", "list", ...dirs]).out, /personal\s+1\.0\.0/)
    const un = run(["blueprint", "uninstall", "personal", ...dirs])
    assert.equal(un.status, 0)
    assert.ok(!fs.existsSync(path.join(paths.stateDir, "personal")))
  })
})
