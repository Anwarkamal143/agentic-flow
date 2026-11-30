# How backups are made and checked

**Status:** accepted (#141, Phase E slice 3, 2026-11-30). Routine and reversible choices within ADR-0083.

## Decision

- **Commands.** `factory backup create <dir>` asks the runtime (`POST /v1/backups`) and waits for it to end. `factory backup list` shows every backup, with why one failed. `status` and the dashboard's Backups page show the newest too. `factory backup verify <dir>` needs no runtime. Each backup has a row (`backups`) and the events `backup.started`, `backup.succeeded` and `backup.failed`. At most one runs at a time.
- **Where.** The directory must be empty or not exist. It can't be inside the factory home, the workspace root, a Factory Clone or a registered checkout (links are resolved first). It becomes private to the user: directories 0700, files 0600.
- **Order.** Ref deletion is paused, then `VACUUM INTO` copies the database into the factory home. There the copy is **redacted again**, because a row can be older than the day its secret was marked (ADR-0087), and its file is rewritten so no old text is left in free space. Everything after that is what the copy needs. The manifest is written last, and renamed into place. Only then is the backup `succeeded`.
- **Artifacts.** Each content is checked against its hash. One that holds a secret marked since is redacted, and the copy names it by its new hash. The factory's own files don't change.
- **Git.** A Harness can write to the shared `.git` (Tier 0), so nothing is written there. The refs are read. Then a temporary empty repository that borrows the clone's objects makes the bundle, with none of the clone's configuration, hooks, grafts, shallow file or replacement objects. Symbolic refs are left out. A needed commit that no ref reaches gets a ref under `refs/factory/kept/` in the bundle, so a restored clone keeps it.
- **Which commits are needed.** Required: the base, head, WIP and listed commits of every Attempt; the `(head, base)` of Evidence, Reviews, verification and setup runs; each Worktree's base; the last pushed head; and the last fetched base. One missing **fails the backup** and is named. Others are included if the clone has them: pull request heads and merge commits, foreign and dropped commits, and the commits of secret scans. They may exist only on GitHub, and a failed scan may be about a missing commit.
- **A recorded head is always pinned.** The head of an Attempt cut short (by a crash, an expired lease or a cancel) is pinned at `refs/factory/interrupted/<attempt>`, so a Retry that rewrites its work can't make every later backup fail. It isn't pinned at the Attempt's own ref, because commits kept there are never made again without closing keywords (ADR-0072). If it can't be pinned, that is logged, and recovery goes on.
- **Ref deletion waits** inside `@factory/git`: fetching with `--prune`, removing a Worktree and pruning Worktree records all go through `deletingRefs`, so no caller can forget. A backup first waits for any in progress. Moving a ref isn't deleting one: the commits the copy needs are bundled either way.
- **The directory is claimed** with a file that can be created only once (`ClaimedDirectory`), so no other backup or restore can write to it. It is removed just before the manifest is renamed into place.
- **Failure.** Only what the backup itself wrote is removed, and only from a directory it claimed. Stopping the runtime fails a running one. After a crash, the next start records it as `failed`. Its files stay, and it has no manifest, so it never verifies.
- **The copy is marked** (`restores`, state `snapshot`). Whatever is made from it can't start work (#142), even if its files are copied by hand.
- **The manifest** (format 1) has every file's SHA-256 and size, each clone's refs and required commits, the versions of the factory, Node.js and git, the number of migrations, and a checksum of itself. `verify` compares every file, and refuses an added one. It runs SQLite's own checks, checks the mark, that each Artifact's content is there and that each required commit is listed, and reads every object of each bundle in a temporary directory. The checksums show damage, not who made the backup.

## Consequences

- `@factory/backup` holds the format and the checks, for both the runtime and the CLI. It opens only a backup's database, never the factory's, so the runtime is still the only writer.
- The CLI loads `@factory/backup` only for `backup verify` and `restore`. Loading it for every command, as it first did, made each one start about three times slower (970 ms instead of about 300 ms, measured) and made CLI-heavy tests time out. `cli-start` (integration) counts the modules loaded.
- Fetches wait while a backup runs, so a Task's start or a poll can take longer. Harness Runs go on.

## Known limitations

- It isn't encrypted, has no uncommitted work, and its bundles may hold secrets. The command says so each time. Already pushed or approved history is never rewritten.
- The runtime doesn't answer while SQLite copies the database, which takes longer for a large one.
- A Harness can delete refs and objects itself. So can a head recorded before this version, or one that couldn't be pinned: if its work is rewritten, git can remove the commit after about two weeks. Every later backup then fails and names it.
- An Artifact redacted in a backup has another hash there than the events and Task Packets that name it.
