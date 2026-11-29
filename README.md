# Hanzo Skill

## Overview
Install and manage AI agent skills — ~/.hanzo/skills/ as canonical source, symlinked to all agents

## Tech Stack
- **Language**: TypeScript/JavaScript

## Build & Run
```bash
npm install && npm run build
npm test
```

## Structure
```
skill/
  package-lock.json
  package.json
  src/
  tsconfig.json
```

## Key Files
- `package.json` -- Dependencies and scripts

## License

Dual-licensed `MIT OR Apache-2.0` (`LICENSE-MIT`, `LICENSE-APACHE`), at the
user's option. Relicensed from BSD-3-Clause under HIP-0137 "One License"
(`hanzoai/hips`), which standardises original Hanzo work on the dual
permissive pair. The prior BSD copyright line carries forward unchanged
into `LICENSE-MIT`.

## One name

`@hanzo/skill` reads a skill, checks it, and installs it. There was a second
package, `@hanzo/skills`, holding the reading half; two names differing only in
number are two addresses for one subject, so it was folded in here and deleted.

  skill add <org/repo>     install a skill repository where every agent looks
  skill remove <name>      take it back out, symlinks and all
  skill list               what is installed
  skill validate <dir>     read every SKILL.md under dir with the same parser
                           the loaders use; exit 1 if any cannot be loaded

A repository that ships skills runs `skill validate` in its own CI, so a skill
no agent could load fails there rather than in a catalogue that still counts it.

## Blueprints

A blueprint is a signed starter workspace in one offline file: the skills it
installs, the permissions it asks for, the deployment modes it supports, and
the workspace definitions (agents, routines, apps) the provisioner reads. The
lifecycle is one module, `src/blueprint.ts`, exported from the package so
Hanzo App and Command can call it with no shell (that wiring is
hanzo-inc/app#563 and hanzoai/desktop#66); the CLI is a thin wrapper.

  skill blueprint pack <blueprint.json> --root <dir> --out <bundle>
  skill blueprint sign <bundle> --key <ed25519.pem> --key-id <id>
  skill blueprint verify <bundle> --trust <keys.json>
  skill blueprint plan <bundle> --trust <keys.json> --mode local [--grant a,b]
  skill blueprint install <bundle> --trust <keys.json> --mode local --grant a,b
  skill blueprint rollback <id> --trust <keys.json>
  skill blueprint uninstall <id>
  skill blueprint list

- digest = sha256 over RFC 8785 canonical JSON of `{format, blueprint, files}`;
  signature = Ed25519 over `"hanzo-blueprint-bundle/1\n" + digest`.
- There is no built-in trusted key. A caller that passes no keyring trusts
  nothing, and every bundle is refused. Private keys are read from a file the
  caller names and are never written.
- Install refuses: a bad digest, a file whose hash differs, a file carried but
  not listed, a path that escapes the install directory, an unsigned bundle or
  one signed by an untrusted key, an engine range this build does not meet, an
  unsupported mode, a missing dependency, a permission not granted, and a
  downgrade outside rollback.
- Update never overwrites or deletes a file changed since the blueprint wrote
  it. Re-applying the same bundle changes nothing.
- State and every applied bundle are kept in `~/.hanzo/blueprints/<id>/`, so
  rollback and uninstall work offline.

Built with Hanzo.
