# Tier 1: container execution and clean verification

**Status:** accepted as a design (Phase E grilling, 2026-11-29; summary confirmed by the human directly the same day). Not built: Phase E needs its own go-ahead.

Tests and setup run code an agent may have written, so isolating only the developer would leave a way out. A Worktree's git data is in the Factory Clone, and one Attempt can change a gitignored `node_modules` so that tests always pass. Tier 1 therefore contains every process that can run Repository code, never gives it the Factory Clone, and verifies from a clean copy.

## Decision

- **What runs in containers:** setup, every Harness Run (proposal Stages and reviewers too) and verification, each in its own short-lived container, with no Docker socket or host home. The factory's own git and GitHub work stays on the host and never runs Repository code. The tier is recorded per run; an Attempt is shown as isolated only if every process ran in Tier 1.
- **Choosing the tier:** `securityTier: local | container`, default `local`, frozen per Job; lower levels can only make it stricter. If Docker, the proxy or the Job's image is missing, or the Repository can't run in the image, the work waits with the reason shown. It **never falls back to Tier 0** and uses no Retry. If the proxy stops, its containers are stopped.
- **Git:** the container gets a self-contained copy (no alternates). Its git data is hostile: the host never runs git inside it. A fresh container with no network commits leftovers and writes a bundle. The host checks that the bundle is a regular file, fetches it into a quarantine repository with object checks, and requires the head to descend from the expected base. It then fetches one named ref into the Factory Clone. The Task keeps its own Worktree, uncommitted work survives a crash, and the usual Gates follow. `safe.directory` is set only inside the container.
- **Image:** one factory image (Node 22, git, the supported package managers, a fixed Claude Code), its base pinned by digest. It is built only by a human's command that shows the downloads first, and its id is recorded per run. A Job never downloads, builds, substitutes or switches images. Repository Dockerfiles are never used.
- **Network:** each container has its own internal network, and a factory proxy joined to it is the only way out. The proxy allows listed hostnames on port 443, looks them up itself, and blocks private, local and metadata addresses. Its control interface is unreachable from the containers. Harness Runs reach only the Anthropic hosts shown to be needed, setup `registry.npmjs.org` by default (never with a Claude or GitHub credential), verification nothing. The Factory Level sets the maximum, lower levels only remove hosts, and each Job freezes its list. A host removed at the Factory Level is also removed for running Jobs at their next container start (narrowing on read, as in ADR-0032). **An allowed host can still be used to leak data**, and the UI says so.
- **Clean verification:** verification and setup run in a fresh copy of the exact commit; the dependencies installed there are then used offline. Reviewers get a separate read-only copy. No writable cache or dependency is shared between Jobs, with Tier 0, or between the Harness and verification, and the host never runs a container's dependencies. Every setup is a `setup_runs` row, must leave git status clean, and fails as `setup_failed`, never Rework. Lifecycle scripts are off unless a human turns them on for a Tier 1 Repository: audited, frozen per Job, never from repo content.
- **Limits:** non-root, read-only root, no capabilities, no privilege escalation, default seccomp. The defaults are 2 CPUs, 2 GiB and 512 processes, set at the Factory Level and frozen per Job; possible total memory is checked before each start. Disk use is **monitored** (stopped at 10 GiB), not a hard limit. Any OOM kill during setup or verification is `container_resources`, even at exit 0, never a pass; a Harness Run that still finishes only records it.
- **Blocker `container_resources`:** retry now; grant this Job an audited amount within a human-set Factory ceiling and the memory available (resources only, never mounts, network, privileges or credentials); or cancel the Job. Neither of the first two uses a Retry or Rework, and the old container must first be confirmed stopped.
- **Recovery:** a unique id is saved before the container is created and put on it as a label. The factory reconnects only if the id and settings match; an uncertain stop is `recovery_uncertain`, and nothing new starts. Docker's own logs hold unredacted output: they are size-limited, read only through redaction, and removed with the container once the output is recorded.

## Changes to earlier rules

Under Tier 1 only, this replaces the shared package store (ARCHITECTURE §10), "only the worktree and caches are mounted" (§11), and ADR-0047's once-per-Worktree setup with shared caches. **Tier 0 keeps ADR-0047**, so an agent there can still tamper with `node_modules` and the shared cache: a documented limitation of a guardrail.

## Evidence

A throwaway prototype (2026-11-29; Docker Desktop 29.8.2 on macOS, the local `node:22`) passed 43 of 43 checks in its final full run, after earlier runs with failures. It had no credentials, downloads or Harness Runs. PROGRESS.md ("Human decisions") lists the failures and what was not tested, including the real Claude Code, the image build, registry setup, Docker outages, IPv6, address changes after the proxy's check, the full 10 GiB limit, and Linux hosts. **It is not proof of isolation, and it is not E4.**

## Considered options

- Mounting the Factory Clone as writable: an agent could change other Jobs' refs, or git config that the host later runs.
- Factory-made commits only: it would change the developer contract and still need a safe way to import the files.
- Repository Dockerfiles or images: building them runs untrusted code. Custom images are Phase F.

## Consequences

Tier 1 is slower: every verification installs its dependencies again. Phase F: custom images, other languages, private registries that need a login, services outside the container, and shared read-only caches.
