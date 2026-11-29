# The opt-in Claude token for Tier 1 (a permission expansion)

**Status:** accepted, **to be built and tested with fake tokens only**. The human approved this directly on 2026-11-29 (Phase E grilling, Q34). No real token may be created, read or used. Turning it on and the first real run each need the human's separate approval. Not built: Phase E needs its own go-ahead.

A Linux container can't use a login stored in the macOS Keychain, so subscription Jobs need another credential to use Tier 1. This goes beyond ADR-0015, which grants exactly `ANTHROPIC_API_KEY`.

## The grant

- **Named, opt-in and off by default.** It covers exactly `CLAUDE_CODE_OAUTH_TOKEN`. A human creates the token, and the factory reads it from the runtime's environment without storing it. It never reads the Keychain or mounts `~/.claude`.
- **Tier 1 Harness Runs only:** never Tier 0, setup, verification or the factory's own commands. The run gets only the credential for the chosen billing mode, never both. If that credential is missing, the run is refused.
- **Never saved by Docker.** A value passed with `-e` becomes part of the container's stored configuration. Each credential a Tier 1 run uses, including ADR-0015's API key, must reach only the Harness process without Docker saving it. **This was not tested in the prototype:** a fake-token test must prove it before the grant is built.
- **Redaction** learns the value, and the exposure wording is defined once, as in ADR-0015.

## What it exposes

The agent, and any command it runs, can read the token and leak it through an allowed host. **A container doesn't prevent that.** The UI says so and explains how to replace or revoke the token; that process must be checked against official sources before it is written down.

## Consequences

While the grant is off, subscription Jobs can't use Tier 1; API-key Jobs can. E4 uses the Fake Harness, so it doesn't prove that the real Claude Code works in Tier 1. Until a separately approved real run succeeds, reports say that this is untested.
