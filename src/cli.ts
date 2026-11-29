#!/usr/bin/env node

/**
 * @hanzo/skill CLI
 *
 * Usage:
 *   npx @hanzo/skill add bootnode/skills      Install skills from GitHub
 *   npx @hanzo/skill add hanzoai/skills       Install Hanzo ecosystem skills
 *   npx @hanzo/skill remove bootnode-skills    Remove skills and symlinks
 *   npx @hanzo/skill list                      List installed skills
 *   npx @hanzo/skill validate <dir>            Check every SKILL.md under dir
 *   npx @hanzo/skill                           Show help
 */

import fs from "node:fs"
import crypto from "node:crypto"
import { addSkills, removeSkills, listSkills, symlinkToAgents, unlinkFromAgents, HANZO_SKILLS_DIR, AGENT_SKILL_DIRS } from "./install.js"
import {
  BlueprintError,
  DEPLOYMENT_MODES,
  HANZO_BLUEPRINTS_DIR,
  applyInstall,
  listInstalled,
  packBundle,
  planInstall,
  readKeyring,
  rollback,
  signBundle,
  uninstall,
  verifyBundle,
  type DeploymentMode,
  type Paths,
  type Plan,
} from "./blueprint.js"

const BOLD = "\x1b[1m"
const DIM = "\x1b[2m"
const GREEN = "\x1b[32m"
const RED = "\x1b[31m"
const YELLOW = "\x1b[33m"
const CYAN = "\x1b[36m"
const RESET = "\x1b[0m"

function log(msg: string) { console.log(msg) }
function err(msg: string) { console.error(`${RED}error${RESET}: ${msg}`) }

const HELP = `
${BOLD}@hanzo/skill${RESET} — Manage AI agent skills

${DIM}Installs to ~/.hanzo/skills/ and symlinks to all agent directories${RESET}

${BOLD}USAGE${RESET}
  npx @hanzo/skill <command> [options]

${BOLD}COMMANDS${RESET}
  add <repo>       Install skills from a GitHub repository
  remove <name>    Remove an installed skill directory
  list             List all installed skills
  validate <dir>   Read every SKILL.md under dir and report the ones that
                   cannot be loaded. Exits non-zero if any cannot.
  blueprint <cmd>  Signed starter blueprints, installed from one offline file:
    pack <blueprint.json> --out <bundle>     build an unsigned bundle
    sign <bundle> --key <pem> --key-id <id>  add an Ed25519 signature
    verify <bundle> --trust <keys.json>      check digest, files and signature
    plan <bundle> --trust <keys.json> --mode <mode> [--grant a,b]
                                             show what install would change
    install <bundle> ...same flags as plan   install or update; refuses
                                             ungranted permissions
    rollback <id> --trust <keys.json>        back to the previous generation
    uninstall <id>                           remove it; keeps edited files
    list                                     installed blueprints
    Modes: local, hybrid, cloud, self-hosted. --json prints machine output.
    --skills-dir and --state-dir install somewhere other than ~/.hanzo.

${BOLD}EXAMPLES${RESET}
  ${CYAN}npx @hanzo/skill add bootnode/skills${RESET}      ${DIM}# Bootnode blockchain APIs${RESET}
  ${CYAN}npx @hanzo/skill add hanzoai/skills${RESET}       ${DIM}# Full Hanzo ecosystem${RESET}
  ${CYAN}npx @hanzo/skill add luxfi/skills${RESET}         ${DIM}# Lux Cloud APIs${RESET}
  ${CYAN}npx @hanzo/skill remove bootnode-skills${RESET}   ${DIM}# Remove + unlink${RESET}
  ${CYAN}npx @hanzo/skill list${RESET}                     ${DIM}# Show installed${RESET}

${BOLD}AGENT DIRECTORIES${RESET}
  ${DIM}Symlinks are created in:${RESET}
  ~/.claude/skills/     ${DIM}(Claude Code)${RESET}
  ~/.agents/skills/     ${DIM}(Codex, Openclaw)${RESET}
  ~/.cursor/skills/     ${DIM}(Cursor)${RESET}
  ~/.hanzo/bot/skills/  ${DIM}(Hanzo Bot)${RESET}

${DIM}https://hanzo.ai${RESET}
`

async function main() {
  const args = process.argv.slice(2)
  const command = args[0]

  if (!command || command === "help" || command === "--help" || command === "-h") {
    log(HELP)
    return
  }

  if (command === "add") {
    const url = args[1]
    if (!url) { err("Missing repository URL. Usage: npx @hanzo/skill add <org/repo>"); process.exit(1) }
    const force = args.includes("--force")

    log(`\n${BOLD}Adding skills from:${RESET} ${url}`)

    try {
      const result = await addSkills(url, { force })
      log(`\n${GREEN}Skills added successfully.${RESET}`)
      log(`${DIM}Skills found:${RESET} ${result.count}`)
      log(`${DIM}Canonical:${RESET}   ${result.targetDir}`)
      if (result.linked.length > 0) {
        log(`${DIM}Symlinked to:${RESET}`)
        for (const dir of result.linked) {
          log(`  ${DIM}-${RESET} ${dir}/${result.dirName}`)
        }
      }
      log(`\n${DIM}All agents (Claude Code, Cursor, Codex, Openclaw, Hanzo Bot) now see these skills.${RESET}\n`)
    } catch (e) {
      err(String(e instanceof Error ? e.message : e))
      process.exit(1)
    }
    return
  }

  if (command === "remove" || command === "rm") {
    const name = args[1]
    if (!name) { err("Missing skill name. Usage: npx @hanzo/skill remove <name>"); process.exit(1) }

    try {
      log(`Removing ${name}...`)
      await removeSkills(name)
      log(`${GREEN}Skills removed from ~/.hanzo/skills/ and all agent directories.${RESET}\n`)
    } catch (e) {
      err(String(e instanceof Error ? e.message : e))
      process.exit(1)
    }
    return
  }

  if (command === "list" || command === "ls") {
    const skills = await listSkills()
    if (skills.length === 0) {
      log(`\n${DIM}No skills installed.${RESET}`)
      log(`\n${DIM}Install with:${RESET} npx @hanzo/skill add hanzoai/skills\n`)
      return
    }
    log(`\n${BOLD}Installed skills${RESET} ${DIM}(${HANZO_SKILLS_DIR})${RESET}\n`)
    for (const s of skills) {
      log(`  ${BOLD}${s.name}${RESET}  ${DIM}${s.count} skills${RESET}`)
    }
    log(`\n${DIM}Symlinked to ${AGENT_SKILL_DIRS.length} agent directories.${RESET}\n`)
    return
  }

  if (command === "validate") {
    // A skill nobody can load is worse than one nobody wrote, because the
    // catalogue still counts it. This reads each document with the same parser
    // the loaders use, so a repository can hold itself to that in CI.
    const dirs = args.slice(1).filter((a) => !a.startsWith("-"))
    if (dirs.length === 0) { err("Missing directory. Usage: npx @hanzo/skill validate <dir>"); process.exit(1) }

    // Loaded here, not at the top: it pulls in the YAML and schema parsers,
    // which no other command needs.
    const { scanDir } = await import("./node.js")
    let valid = 0
    const bad: Array<{ path: string; message: string }> = []
    for (const dir of dirs) {
      const { skills, errors } = await scanDir(dir, { scope: "repo" })
      valid += skills.length
      for (const e of errors) bad.push({ path: `${dir}/${e.path}`, message: e.message })
    }
    for (const b of bad) log(`${RED}cannot load${RESET} ${b.path}: ${b.message}`)
    log(`${valid} load, ${bad.length} cannot`)
    if (bad.length > 0) process.exit(1)
    return
  }

  if (command === "blueprint") {
    await blueprintCommand(args.slice(1))
    return
  }

  err(`Unknown command: ${command}`)
  log(HELP)
  process.exit(1)
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  if (i === -1) return undefined
  const v = args[i + 1]
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`)
  return v
}

function need(args: string[], name: string): string {
  const v = flag(args, name)
  if (v === undefined) throw new Error(`missing ${name}`)
  return v
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8")) as unknown
}

function printPlan(plan: Plan, json: boolean): void {
  if (json) { log(JSON.stringify(plan, null, 2)); return }
  log(`${BOLD}${plan.id}${RESET} ${plan.from ?? "(not installed)"} -> ${plan.to}  ${DIM}${plan.mode}, signed by ${plan.signedBy.join(", ")}${RESET}`)
  log(`${DIM}${plan.digest}${RESET}`)
  if (plan.permissions.length > 0) {
    log(`\n${BOLD}Permissions${RESET}`)
    for (const p of plan.permissions) {
      const mark = plan.ungranted.includes(p.scope) ? `${YELLOW}needs approval${RESET}` : `${GREEN}granted${RESET}`
      log(`  ${p.scope}  ${mark}  ${DIM}${p.reason}${RESET}`)
    }
  }
  log(`\n${BOLD}Files${RESET}`)
  for (const f of plan.files) log(`  ${f.action.padEnd(15)} ${f.path}`)
  for (const m of plan.migrations) log(`\n${YELLOW}migration${RESET} ${m}`)
  if (plan.noop) log(`\n${DIM}Already installed; nothing to change.${RESET}`)
}

async function blueprintCommand(args: string[]): Promise<void> {
  const sub = args[0]
  const target = args[1]
  const json = args.includes("--json")
  const paths: Paths = {
    skillsDir: flag(args, "--skills-dir") ?? HANZO_SKILLS_DIR,
    stateDir: flag(args, "--state-dir") ?? HANZO_BLUEPRINTS_DIR,
  }
  // Agents only look in the canonical directory; an install anywhere else is
  // private to whoever asked for it and is not linked into them.
  const linked = paths.skillsDir === HANZO_SKILLS_DIR
  const trust = () => readKeyring(need(args, "--trust"))
  const mode = (): DeploymentMode => {
    const m = need(args, "--mode")
    if (!(DEPLOYMENT_MODES as readonly string[]).includes(m)) throw new Error(`--mode must be one of ${DEPLOYMENT_MODES.join(", ")}`)
    return m as DeploymentMode
  }
  const grant = () => (flag(args, "--grant") ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  const subject = (what: string) => {
    if (!target || target.startsWith("--")) throw new Error(`missing ${what}`)
    return target
  }

  try {
    switch (sub) {
      case "pack": {
        const file = subject("<blueprint.json>")
        const { include, ...manifest } = readJson(file) as Record<string, unknown> & { include?: unknown }
        if (!Array.isArray(include) || !include.every((i) => typeof i === "string")) throw new Error(`${file} needs "include": [paths]`)
        const root = flag(args, "--root") ?? process.cwd()
        const bundle = packBundle(manifest as Parameters<typeof packBundle>[0], root, include as string[])
        fs.writeFileSync(need(args, "--out"), `${JSON.stringify(bundle)}\n`)
        log(`${bundle.blueprint.id}@${bundle.blueprint.version} ${bundle.digest} (${bundle.blueprint.files.length} files, unsigned)`)
        return
      }
      case "sign": {
        const file = subject("<bundle>")
        const key = crypto.createPrivateKey(fs.readFileSync(need(args, "--key")))
        const bundle = signBundle(readJson(file) as Parameters<typeof signBundle>[0], need(args, "--key-id"), key)
        fs.writeFileSync(file, `${JSON.stringify(bundle)}\n`)
        log(`signed ${bundle.digest} as ${need(args, "--key-id")}`)
        return
      }
      case "verify": {
        const { bundle, signedBy } = verifyBundle(readJson(subject("<bundle>")), trust())
        log(`${GREEN}ok${RESET} ${bundle.blueprint.id}@${bundle.blueprint.version} ${bundle.digest} signed by ${signedBy.join(", ")}`)
        return
      }
      case "plan": {
        const { bundle: _b, ...plan } = planInstall(readJson(subject("<bundle>")), { trusted: trust(), mode: mode(), grant: grant(), paths })
        printPlan(plan, json)
        return
      }
      case "install": {
        const result = applyInstall(readJson(subject("<bundle>")), { trusted: trust(), mode: mode(), grant: grant(), paths })
        if (linked && result.applied) await symlinkToAgents(result.id)
        printPlan(result, json)
        if (!json && result.applied) log(`\n${GREEN}Installed ${result.id}@${result.to}.${RESET} Undo with: skill blueprint ${result.from ? "rollback" : "uninstall"} ${result.id}`)
        return
      }
      case "rollback": {
        const result = rollback(subject("<id>"), { trusted: trust(), paths })
        printPlan(result, json)
        if (!json) log(`\n${GREEN}Rolled ${result.id} back to ${result.to}.${RESET}`)
        return
      }
      case "uninstall": {
        const id = subject("<id>")
        const result = uninstall(id, { paths })
        if (linked && result.kept.length === 0) await unlinkFromAgents(id)
        if (json) { log(JSON.stringify(result, null, 2)); return }
        log(`${GREEN}Removed ${id}${RESET} (${result.removed.length} files).`)
        for (const k of result.kept) log(`  ${YELLOW}kept${RESET} ${k} ${DIM}(changed since install)${RESET}`)
        return
      }
      case "list": {
        const all = listInstalled(paths)
        if (json) { log(JSON.stringify(all, null, 2)); return }
        if (all.length === 0) { log(`${DIM}No blueprints installed.${RESET}`); return }
        for (const b of all) log(`  ${b.id}  ${b.current.version}  ${DIM}${b.current.mode}, ${b.generations} generation(s)${RESET}`)
        return
      }
      default:
        throw new Error(`unknown blueprint command ${sub ?? ""}; see skill --help`)
    }
  } catch (e) {
    if (e instanceof BlueprintError) err(`${e.code}: ${e.message}`)
    else err(String(e instanceof Error ? e.message : e))
    process.exit(1)
  }
}

main().catch((e) => { err(String(e)); process.exit(1) })
