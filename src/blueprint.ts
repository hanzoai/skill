/**
 * Blueprints — a signed, offline bundle of skills and workspace definitions,
 * and the one lifecycle that puts it on a machine: verify, plan, apply,
 * rollback, uninstall.
 *
 * A bundle is a single JSON file. It carries the blueprint manifest, every
 * file the blueprint installs (base64), a digest over both, and detached
 * Ed25519 signatures over that digest. Nothing is fetched at install time, so
 * a bundle copied onto an air-gapped machine installs the same way it does
 * online.
 *
 *   digest    = "sha256:" + hex(sha256(JCS({ format, blueprint, files })))
 *   signature = Ed25519(utf8("hanzo-blueprint-bundle/1\n" + digest))
 *
 * JCS is RFC 8785 canonical JSON, so the digest is the same whichever runtime
 * computes it. The prefix is domain separation: a signature over a blueprint
 * digest can never be replayed as a signature over anything else.
 *
 * Trust is never implied. Every verifying call takes the keyring it trusts;
 * this module has no built-in key, so a caller that supplies none trusts
 * nothing and every bundle is refused.
 *
 * Install state lives beside the installed files, one JSON per blueprint,
 * holding every generation that was applied and the bundle bytes of each, so
 * rollback is a local operation that needs no network and no registry.
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const BUNDLE_FORMAT = "hanzo-blueprint-bundle/1"
export const BLUEPRINT_API_VERSION = "hanzo.ai/blueprint/v1"
/** The blueprint lifecycle this build implements; blueprints name a range of it. */
export const BLUEPRINT_ENGINE_VERSION = "1.0.0"
export const DEPLOYMENT_MODES = ["local", "hybrid", "cloud", "self-hosted"] as const
export type DeploymentMode = (typeof DEPLOYMENT_MODES)[number]

/** Where blueprint state lives when the caller does not say. */
export const HANZO_BLUEPRINTS_DIR = path.join(os.homedir(), ".hanzo", "blueprints")

export class BlueprintError extends Error {
  constructor(readonly code: BlueprintErrorCode, message: string) {
    super(message)
    this.name = "BlueprintError"
  }
}

export type BlueprintErrorCode =
  | "malformed"
  | "digest-mismatch"
  | "file-hash-mismatch"
  | "untrusted"
  | "bad-signature"
  | "incompatible-engine"
  | "unsupported-mode"
  | "missing-dependency"
  | "permission-not-granted"
  | "downgrade"
  | "not-installed"
  | "no-previous-generation"

// ── Types ────────────────────────────────────────────────

export interface BlueprintFile {
  path: string
  sha256: string
  bytes: number
}

export interface BlueprintPermission {
  /** A capability scope, e.g. "calendar.read". */
  scope: string
  /** Why the blueprint needs it, shown to the person granting it. */
  reason: string
}

export interface BlueprintDependency {
  id: string
  /** A version range, e.g. ">=1.0.0 <2.0.0". */
  version: string
}

export interface Blueprint {
  apiVersion: typeof BLUEPRINT_API_VERSION
  kind: "WorkspaceBlueprint"
  id: string
  version: string
  title: string
  description: string
  /** SPDX license expression covering every file in the bundle. */
  license: string
  /** Where the bundle was built from: repository URL, commit and path. */
  source: { repository: string; commit: string; path: string }
  /** Notices that must travel with the files (upstream attributions). */
  notices: string[]
  requires: { engine: string }
  deploymentModes: DeploymentMode[]
  dependencies: BlueprintDependency[]
  permissions: BlueprintPermission[]
  files: BlueprintFile[]
  /**
   * Workspace definitions the provisioner reads (agents, routines, apps,
   * schemas, budgets, models, onboarding, evaluations). They are covered by
   * the digest and signature like everything else; this engine records them
   * in install state and does not interpret them.
   */
  workspace: Record<string, unknown>
  /** Upgrade notes keyed by the version range they apply from. */
  migrations: Array<{ from: string; notes: string }>
}

export interface BundleSignature {
  keyId: string
  alg: "ed25519"
  /** base64 */
  sig: string
}

export interface Bundle {
  format: typeof BUNDLE_FORMAT
  blueprint: Blueprint
  /** path -> base64 file bytes */
  files: Record<string, string>
  digest: string
  signatures: BundleSignature[]
}

export interface TrustedKey {
  keyId: string
  /** base64 of the raw 32-byte Ed25519 public key */
  publicKey: string
}

// ── Canonical JSON (RFC 8785) ────────────────────────────

/** RFC 8785 JSON Canonicalization Scheme. */
export function canonicalize(value: unknown): string {
  if (value === null) return "null"
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new BlueprintError("malformed", "non-finite number cannot be canonicalized")
    return JSON.stringify(value)
  }
  if (typeof value === "string") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>
    // Default sort compares UTF-16 code units, which is what RFC 8785 specifies.
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`
  }
  throw new BlueprintError("malformed", `${typeof value} cannot be canonicalized`)
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex")
}

export function bundleDigest(bundle: Pick<Bundle, "format" | "blueprint" | "files">): string {
  return `sha256:${sha256Hex(canonicalize({ format: bundle.format, blueprint: bundle.blueprint, files: bundle.files }))}`
}

function signingMessage(digest: string): Buffer {
  return Buffer.from(`${BUNDLE_FORMAT}\n${digest}`, "utf8")
}

// ── Versions ─────────────────────────────────────────────

function parseVersion(v: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v)
  if (!m) throw new BlueprintError("malformed", `not a version: ${v}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a)
  const y = parseVersion(b)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number)
  return 0
}

/** A range is space-separated comparators (>=, >, <=, <, =), all of which must hold. */
export function satisfies(version: string, range: string): boolean {
  const parts = range.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) throw new BlueprintError("malformed", "empty version range")
  return parts.every((p) => {
    const m = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(p)
    if (!m) throw new BlueprintError("malformed", `not a version comparator: ${p}`)
    const c = compareVersions(version, m[2] as string)
    switch (m[1] ?? "=") {
      case ">=": return c >= 0
      case "<=": return c <= 0
      case ">": return c > 0
      case "<": return c < 0
      default: return c === 0
    }
  })
}

// ── Shape checks ─────────────────────────────────────────

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/
const SCOPE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/

function fail(msg: string): never {
  throw new BlueprintError("malformed", msg)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || v.length === 0) fail(`${what} must be a non-empty string`)
  return v
}

/** A relative POSIX path that cannot escape the directory it is joined to. */
export function isSafeRelativePath(p: string): boolean {
  if (p.length === 0 || p.length > 512) return false
  if (p.startsWith("/") || p.includes("\\") || p.includes("\0") || /^[a-zA-Z]:/.test(p)) return false
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..")
}

/** Check a blueprint manifest and return it typed. Throws `malformed` with the first problem. */
export function checkBlueprint(v: unknown): Blueprint {
  if (!isRecord(v)) fail("blueprint must be an object")
  if (v.apiVersion !== BLUEPRINT_API_VERSION) fail(`apiVersion must be ${BLUEPRINT_API_VERSION}`)
  if (v.kind !== "WorkspaceBlueprint") fail("kind must be WorkspaceBlueprint")
  const id = str(v.id, "id")
  if (!ID.test(id)) fail(`id ${JSON.stringify(id)} must be lowercase letters, digits and dashes`)
  parseVersion(str(v.version, "version"))
  str(v.title, "title")
  str(v.description, "description")
  str(v.license, "license")
  if (!isRecord(v.source)) fail("source must be an object")
  str(v.source.repository, "source.repository")
  if (typeof v.source.commit !== "string" || !/^[0-9a-f]{40}$/.test(v.source.commit)) fail("source.commit must be a 40-hex commit")
  str(v.source.path, "source.path")
  if (!Array.isArray(v.notices) || !v.notices.every((n) => typeof n === "string")) fail("notices must be an array of strings")
  if (!isRecord(v.requires)) fail("requires must be an object")
  satisfies(BLUEPRINT_ENGINE_VERSION, str(v.requires.engine, "requires.engine")) // throws if the range is malformed
  if (!Array.isArray(v.deploymentModes) || v.deploymentModes.length === 0) fail("deploymentModes must name at least one mode")
  for (const m of v.deploymentModes) {
    if (!(DEPLOYMENT_MODES as readonly unknown[]).includes(m)) fail(`unknown deployment mode ${JSON.stringify(m)}`)
  }
  if (!Array.isArray(v.dependencies)) fail("dependencies must be an array")
  for (const d of v.dependencies) {
    if (!isRecord(d) || typeof d.id !== "string" || !ID.test(d.id)) fail("each dependency needs an id")
    satisfies("0.0.0", str(d.version, `dependency ${d.id} version`))
  }
  if (!Array.isArray(v.permissions)) fail("permissions must be an array")
  const scopes = new Set<string>()
  for (const p of v.permissions) {
    if (!isRecord(p) || typeof p.scope !== "string" || !SCOPE.test(p.scope)) fail("each permission needs a dotted scope such as calendar.read")
    str(p.reason, `permission ${p.scope} reason`)
    if (scopes.has(p.scope)) fail(`permission ${p.scope} is listed twice`)
    scopes.add(p.scope)
  }
  if (!Array.isArray(v.files) || v.files.length === 0) fail("files must list at least one file")
  const seen = new Set<string>()
  for (const f of v.files) {
    if (!isRecord(f) || typeof f.path !== "string" || !isSafeRelativePath(f.path)) fail(`unsafe file path ${JSON.stringify(isRecord(f) ? f.path : f)}`)
    if (seen.has(f.path)) fail(`file ${f.path} is listed twice`)
    seen.add(f.path)
    if (typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256)) fail(`file ${f.path} needs a sha256`)
    if (typeof f.bytes !== "number" || !Number.isInteger(f.bytes) || f.bytes < 0) fail(`file ${f.path} needs a byte count`)
  }
  if (!isRecord(v.workspace)) fail("workspace must be an object")
  if (!Array.isArray(v.migrations)) fail("migrations must be an array")
  for (const m of v.migrations) {
    if (!isRecord(m)) fail("each migration must be an object")
    satisfies("0.0.0", str(m.from, "migration from"))
    str(m.notes, "migration notes")
  }
  return v as unknown as Blueprint
}

function checkBundleShape(v: unknown): Bundle {
  if (!isRecord(v)) fail("bundle must be an object")
  if (v.format !== BUNDLE_FORMAT) fail(`format must be ${BUNDLE_FORMAT}`)
  checkBlueprint(v.blueprint)
  if (!isRecord(v.files)) fail("files must be an object")
  for (const [p, b] of Object.entries(v.files)) {
    if (typeof b !== "string") fail(`file ${p} must be base64`)
  }
  if (typeof v.digest !== "string") fail("digest must be a string")
  if (!Array.isArray(v.signatures)) fail("signatures must be an array")
  for (const s of v.signatures) {
    if (!isRecord(s) || typeof s.keyId !== "string" || s.alg !== "ed25519" || typeof s.sig !== "string") {
      fail("each signature needs keyId, alg ed25519 and sig")
    }
  }
  return v as unknown as Bundle
}

// ── Pack, sign, verify ───────────────────────────────────

/**
 * Build an unsigned bundle. `source` is the blueprint manifest without
 * `files`; `include` lists the relative paths under `root` to carry, each a
 * file or a directory walked in full.
 */
export function packBundle(
  source: Omit<Blueprint, "files">,
  root: string,
  include: string[],
): Bundle {
  const paths: string[] = []
  const walk = (rel: string) => {
    if (!isSafeRelativePath(rel)) fail(`unsafe include path ${rel}`)
    const abs = path.join(root, rel)
    const st = fs.lstatSync(abs)
    if (st.isSymbolicLink()) fail(`${rel} is a symlink; bundles carry files only`)
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) {
        if (name.startsWith(".")) continue
        walk(`${rel}/${name}`)
      }
    } else if (st.isFile()) {
      paths.push(rel)
    }
  }
  for (const rel of include) walk(rel)
  paths.sort()
  const files: Record<string, string> = {}
  const listed: BlueprintFile[] = []
  for (const rel of paths) {
    if (rel in files) continue
    const bytes = fs.readFileSync(path.join(root, rel))
    files[rel] = bytes.toString("base64")
    listed.push({ path: rel, sha256: sha256Hex(bytes), bytes: bytes.length })
  }
  const blueprint = checkBlueprint({ ...source, files: listed })
  const unsigned = { format: BUNDLE_FORMAT, blueprint, files } as const
  return { ...unsigned, digest: bundleDigest(unsigned), signatures: [] }
}

/** Add a signature. The private key never leaves the caller; it is not written anywhere. */
export function signBundle(bundle: Bundle, keyId: string, privateKey: crypto.KeyObject): Bundle {
  if (privateKey.asymmetricKeyType !== "ed25519") throw new BlueprintError("malformed", "signing key must be Ed25519")
  const digest = bundleDigest(bundle)
  if (digest !== bundle.digest) throw new BlueprintError("digest-mismatch", "bundle changed since its digest was computed")
  const sig = crypto.sign(null, signingMessage(digest), privateKey).toString("base64")
  return { ...bundle, signatures: [...bundle.signatures.filter((s) => s.keyId !== keyId), { keyId, alg: "ed25519", sig }] }
}

/** The raw 32-byte public key, base64, as a keyring entry holds it. */
export function exportPublicKey(key: crypto.KeyObject): string {
  const jwk = key.export({ format: "jwk" })
  if (jwk.crv !== "Ed25519" || typeof jwk.x !== "string") throw new BlueprintError("malformed", "not an Ed25519 key")
  return Buffer.from(jwk.x, "base64url").toString("base64")
}

function importPublicKey(k: TrustedKey): crypto.KeyObject {
  const raw = Buffer.from(k.publicKey, "base64")
  if (raw.length !== 32) throw new BlueprintError("malformed", `key ${k.keyId} is not a 32-byte Ed25519 public key`)
  return crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" })
}

export interface Verified {
  bundle: Bundle
  /** keyIds of trusted keys whose signature checked */
  signedBy: string[]
}

/**
 * Check everything a bundle claims: shape, digest, every file's hash and
 * size, no file carried that the manifest does not list, and at least one
 * valid signature by a key in `trusted`. Any failure throws; nothing partial
 * is returned.
 */
export function verifyBundle(input: unknown, trusted: TrustedKey[]): Verified {
  const bundle = checkBundleShape(input)
  const digest = bundleDigest(bundle)
  if (digest !== bundle.digest) {
    throw new BlueprintError("digest-mismatch", `digest is ${digest}, bundle claims ${bundle.digest}`)
  }
  const listed = new Map(bundle.blueprint.files.map((f) => [f.path, f]))
  for (const p of Object.keys(bundle.files)) {
    if (!listed.has(p)) throw new BlueprintError("file-hash-mismatch", `${p} is carried but not listed`)
  }
  for (const f of bundle.blueprint.files) {
    const b64 = bundle.files[f.path]
    if (b64 === undefined) throw new BlueprintError("file-hash-mismatch", `${f.path} is listed but not carried`)
    const bytes = Buffer.from(b64, "base64")
    if (bytes.toString("base64") !== b64) throw new BlueprintError("file-hash-mismatch", `${f.path} is not canonical base64`)
    if (bytes.length !== f.bytes || sha256Hex(bytes) !== f.sha256) {
      throw new BlueprintError("file-hash-mismatch", `${f.path} does not match its sha256`)
    }
  }
  const keys = new Map(trusted.map((k) => [k.keyId, k]))
  const message = signingMessage(digest)
  const signedBy: string[] = []
  let badTrusted = false
  for (const s of bundle.signatures) {
    const k = keys.get(s.keyId)
    if (!k) continue
    if (crypto.verify(null, message, importPublicKey(k), Buffer.from(s.sig, "base64"))) signedBy.push(s.keyId)
    else badTrusted = true
  }
  if (signedBy.length === 0) {
    if (badTrusted) throw new BlueprintError("bad-signature", "a trusted key's signature does not match this bundle")
    throw new BlueprintError("untrusted", bundle.signatures.length === 0
      ? "bundle is unsigned"
      : `no signature from a trusted key (signed by ${bundle.signatures.map((s) => s.keyId).join(", ")})`)
  }
  return { bundle, signedBy }
}

// ── Install state ────────────────────────────────────────

export interface Generation {
  version: string
  digest: string
  mode: DeploymentMode
  signedBy: string[]
  granted: string[]
  appliedAt: string
  /** path -> sha256 of what this generation wrote */
  files: Record<string, string>
}

export interface InstallState {
  id: string
  /** oldest first; the last is what is installed */
  generations: Generation[]
}

export interface Paths {
  /** Installed files go to `<skillsDir>/<id>/`. */
  skillsDir: string
  /** State and retained bundles go to `<stateDir>/<id>/`. */
  stateDir: string
}

function stateFile(paths: Paths, id: string): string {
  return path.join(paths.stateDir, id, "state.json")
}

function bundleFile(paths: Paths, id: string, digest: string): string {
  return path.join(paths.stateDir, id, `${digest.replace(/^sha256:/, "")}.bundle.json`)
}

export function readState(paths: Paths, id: string): InstallState | undefined {
  try {
    return JSON.parse(fs.readFileSync(stateFile(paths, id), "utf8")) as InstallState
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw e
  }
}

function writeAtomic(file: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

function writeState(paths: Paths, state: InstallState): void {
  writeAtomic(stateFile(paths, state.id), `${JSON.stringify(state, null, 2)}\n`)
}

function hashOnDisk(file: string): string | undefined {
  try {
    const st = fs.lstatSync(file)
    if (!st.isFile()) return "not-a-file"
    return sha256Hex(fs.readFileSync(file))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw e
  }
}

// ── Plan ─────────────────────────────────────────────────

export type FileAction =
  /** not on disk; will be written */
  | "create"
  /** on disk as the blueprint last wrote it; will be replaced */
  | "update"
  /** already what the bundle carries */
  | "unchanged"
  /** changed on disk since the blueprint wrote it, or never written by it; left as it is */
  | "keep-customized"
  /** written by the previous generation, dropped by this one, untouched since; will be deleted */
  | "delete"

export interface PlannedFile {
  path: string
  action: FileAction
}

export interface Plan {
  id: string
  from: string | undefined
  to: string
  digest: string
  mode: DeploymentMode
  signedBy: string[]
  /** scopes the blueprint asks for, each with its reason */
  permissions: BlueprintPermission[]
  /** scopes asked for that are neither granted now nor by an earlier generation */
  ungranted: string[]
  files: PlannedFile[]
  /** migration notes whose `from` range the installed version satisfies */
  migrations: string[]
  /** true when applying would change nothing */
  noop: boolean
}

export interface PlanOptions {
  trusted: TrustedKey[]
  mode: DeploymentMode
  /** scopes the person has approved for this install */
  grant?: string[]
  paths: Paths
  /** Set only by rollback: allow going to an older version. */
  allowDowngrade?: boolean
}

/**
 * Work out exactly what applying `input` would do, without touching disk.
 * Throws for anything that would make the install unsafe or wrong; a plan
 * that returns is one `applyPlan` will carry out.
 */
export function planInstall(input: unknown, opts: PlanOptions): Plan & { bundle: Bundle } {
  const { bundle, signedBy } = verifyBundle(input, opts.trusted)
  const bp = bundle.blueprint
  if (!satisfies(BLUEPRINT_ENGINE_VERSION, bp.requires.engine)) {
    throw new BlueprintError("incompatible-engine", `${bp.id}@${bp.version} needs engine ${bp.requires.engine}; this is ${BLUEPRINT_ENGINE_VERSION}`)
  }
  if (!bp.deploymentModes.includes(opts.mode)) {
    throw new BlueprintError("unsupported-mode", `${bp.id} supports ${bp.deploymentModes.join(", ")}, not ${opts.mode}`)
  }
  for (const dep of bp.dependencies) {
    const installed = readState(opts.paths, dep.id)?.generations.at(-1)
    if (!installed || !satisfies(installed.version, dep.version)) {
      throw new BlueprintError("missing-dependency", `${bp.id} needs ${dep.id} ${dep.version}; ${installed ? `${installed.version} is installed` : "it is not installed"}`)
    }
  }
  const state = readState(opts.paths, bp.id)
  const current = state?.generations.at(-1)
  if (current && compareVersions(bp.version, current.version) < 0 && !opts.allowDowngrade) {
    throw new BlueprintError("downgrade", `${bp.id} ${current.version} is installed; ${bp.version} is older (use rollback)`)
  }
  const granted = new Set([...(current?.granted ?? []), ...(opts.grant ?? [])])
  const ungranted = bp.permissions.map((p) => p.scope).filter((s) => !granted.has(s))

  const dir = path.join(opts.paths.skillsDir, bp.id)
  const files: PlannedFile[] = []
  for (const f of bp.files) {
    const onDisk = hashOnDisk(path.join(dir, f.path))
    const wrote = current?.files[f.path]
    let action: FileAction
    if (onDisk === undefined) action = "create"
    else if (onDisk === f.sha256) action = "unchanged"
    else if (wrote !== undefined && onDisk === wrote) action = "update"
    else action = "keep-customized"
    files.push({ path: f.path, action })
  }
  const next = new Set(bp.files.map((f) => f.path))
  for (const [p, wrote] of Object.entries(current?.files ?? {})) {
    if (next.has(p)) continue
    const onDisk = hashOnDisk(path.join(dir, p))
    if (onDisk === undefined) continue
    files.push({ path: p, action: onDisk === wrote ? "delete" : "keep-customized" })
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const migrations = current
    ? bp.migrations.filter((m) => satisfies(current.version, m.from)).map((m) => m.notes)
    : []
  const noop = current?.digest === bundle.digest && current.mode === opts.mode && ungranted.length === 0
    && files.every((f) => f.action === "unchanged" || f.action === "keep-customized")
  return {
    id: bp.id,
    from: current?.version,
    to: bp.version,
    digest: bundle.digest,
    mode: opts.mode,
    signedBy,
    permissions: bp.permissions,
    ungranted,
    files,
    migrations,
    noop,
    bundle,
  }
}

// ── Apply, rollback, uninstall ───────────────────────────

function removeEmptyParents(file: string, stop: string): void {
  let dir = path.dirname(file)
  while (dir.startsWith(stop) && dir !== stop) {
    try { fs.rmdirSync(dir) } catch { return }
    dir = path.dirname(dir)
  }
}

export interface ApplyResult extends Plan {
  /** false when the plan was a no-op and nothing was written */
  applied: boolean
}

/**
 * Plan and carry it out. Refuses unless every permission the blueprint asks
 * for is granted. Files the person changed are never overwritten or deleted.
 * Applying the same bundle twice changes nothing the second time.
 */
export function applyInstall(input: unknown, opts: PlanOptions): ApplyResult {
  const { bundle, ...plan } = planInstall(input, opts)
  if (plan.ungranted.length > 0) {
    throw new BlueprintError("permission-not-granted", `${plan.id} asks for ${plan.ungranted.join(", ")}, which have not been granted`)
  }
  if (plan.noop) return { ...plan, applied: false }

  const bp = bundle.blueprint
  const dir = path.join(opts.paths.skillsDir, bp.id)
  // Keep the bundle before touching files, so a crash mid-apply still leaves
  // what is needed to re-apply or roll back.
  writeAtomic(bundleFile(opts.paths, bp.id, bundle.digest), JSON.stringify(bundle))

  const state = readState(opts.paths, bp.id) ?? { id: bp.id, generations: [] }
  const previous = state.generations.at(-1)
  const written: Record<string, string> = {}
  const wanted = new Map(bp.files.map((f) => [f.path, f]))
  for (const f of plan.files) {
    const target = path.join(dir, f.path)
    const spec = wanted.get(f.path)
    switch (f.action) {
      case "create":
      case "update":
        writeAtomic(target, Buffer.from(bundle.files[f.path] as string, "base64"))
        written[f.path] = (spec as BlueprintFile).sha256
        break
      case "unchanged":
        written[f.path] = (spec as BlueprintFile).sha256
        break
      case "keep-customized":
        // Still ours to track if the blueprint carries it, so a later
        // uninstall knows it was customized rather than foreign.
        if (spec && previous?.files[f.path] !== undefined) written[f.path] = previous.files[f.path] as string
        break
      case "delete":
        fs.unlinkSync(target)
        removeEmptyParents(target, dir)
        break
    }
  }
  const granted = [...new Set([...(previous?.granted ?? []), ...(opts.grant ?? [])])]
    .filter((s) => bp.permissions.some((p) => p.scope === s))
    .sort()
  // Re-applying the installed bundle (a repair) replaces its generation
  // rather than stacking a second copy that rollback would step back onto.
  if (previous?.digest === bundle.digest) state.generations.pop()
  state.generations.push({
    version: bp.version,
    digest: bundle.digest,
    mode: opts.mode,
    signedBy: plan.signedBy,
    granted,
    appliedAt: new Date().toISOString(),
    files: written,
  })
  writeState(opts.paths, state)
  return { ...plan, applied: true }
}

/**
 * Go back to the generation before the installed one, from the bundle kept
 * when it was applied. The bundle is verified again against `trusted`, so a
 * key revoked since then also revokes rollback to what it signed.
 */
export function rollback(id: string, opts: { trusted: TrustedKey[]; paths: Paths }): ApplyResult {
  const state = readState(opts.paths, id)
  if (!state || state.generations.length === 0) throw new BlueprintError("not-installed", `${id} is not installed`)
  const prev = state.generations.at(-2)
  if (!prev) throw new BlueprintError("no-previous-generation", `${id} has only one generation; uninstall it instead`)
  const bundle = JSON.parse(fs.readFileSync(bundleFile(opts.paths, id, prev.digest), "utf8")) as unknown
  const result = applyInstall(bundle, {
    trusted: opts.trusted,
    mode: prev.mode,
    grant: prev.granted,
    paths: opts.paths,
    allowDowngrade: true,
  })
  // History was [..., prev, current] and applying pushed the re-applied prev.
  // Drop the old prev and current so it reads [..., prev-as-reapplied]; a
  // second rollback then goes one generation further back. The dropped
  // generation's bundle is no longer needed.
  const after = readState(opts.paths, id) as InstallState
  const [, dropped] = after.generations.splice(-3, 2)
  writeState(opts.paths, after)
  if (dropped && dropped.digest !== prev.digest && !after.generations.some((g) => g.digest === dropped.digest)) {
    fs.rmSync(bundleFile(opts.paths, id, dropped.digest), { force: true })
  }
  return result
}

export interface UninstallResult {
  id: string
  removed: string[]
  /** files changed since install, left in place */
  kept: string[]
}

/**
 * Remove every file the installed generation wrote that is still as written,
 * then the state and retained bundles. Files the person changed are kept and
 * listed.
 */
export function uninstall(id: string, opts: { paths: Paths }): UninstallResult {
  const state = readState(opts.paths, id)
  const current = state?.generations.at(-1)
  if (!state || !current) throw new BlueprintError("not-installed", `${id} is not installed`)
  const dir = path.join(opts.paths.skillsDir, id)
  const removed: string[] = []
  const kept: string[] = []
  for (const [p, wrote] of Object.entries(current.files).sort()) {
    const target = path.join(dir, p)
    const onDisk = hashOnDisk(target)
    if (onDisk === undefined) continue
    if (onDisk === wrote) {
      fs.unlinkSync(target)
      removeEmptyParents(target, dir)
      removed.push(p)
    } else {
      kept.push(p)
    }
  }
  try { fs.rmdirSync(dir) } catch { /* customized files remain */ }
  fs.rmSync(path.join(opts.paths.stateDir, id), { recursive: true, force: true })
  return { id, removed, kept }
}

/** Every installed blueprint and its current generation. */
export function listInstalled(paths: Paths): Array<{ id: string; current: Generation; generations: number }> {
  let names: string[]
  try { names = fs.readdirSync(paths.stateDir) } catch { return [] }
  const out: Array<{ id: string; current: Generation; generations: number }> = []
  for (const id of names.sort()) {
    const s = readState(paths, id)
    const current = s?.generations.at(-1)
    if (s && current) out.push({ id, current, generations: s.generations.length })
  }
  return out
}

/** Read a keyring file: `{ "keys": [{ "keyId", "publicKey" }] }`. */
export function readKeyring(file: string): TrustedKey[] {
  const v = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
  if (!isRecord(v) || !Array.isArray(v.keys)) fail(`${file} must hold { "keys": [...] }`)
  return v.keys.map((k, i) => {
    if (!isRecord(k) || typeof k.keyId !== "string" || typeof k.publicKey !== "string") fail(`${file} key ${i} needs keyId and publicKey`)
    const key = { keyId: k.keyId, publicKey: k.publicKey }
    importPublicKey(key)
    return key
  })
}
