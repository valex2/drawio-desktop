# Queued saves and retained revisions (personal fork)

This fork changes local-file saving in the Electron main process. Two editor
windows can open the same diagram, but they cannot silently save over each
other's changes through this save path. The core editor submodule is unchanged.

## Saving

After path authorization, save requests enter a FIFO queue for the canonical
file path. Every request checks its base revision after it reaches the front.
The revision includes a SHA-256 of the actual bytes read, plus file identity,
size and timestamps. A stale request returns the editor's existing `conflict`
response. The user can then synchronize, save elsewhere, or explicitly overwrite.
There is no automatic merge of diagram pages.

The bytes and descriptor returned by the separate read/stat IPC calls are
paired per window. Overlapping reads of the same file within one window cannot
be paired reliably by the legacy protocol; those return a conservative conflict
on save, rather than trusting a newer descriptor. Reopening the file or an
explicit overwrite resolves that case. Old descriptors without a SHA-256 use
the metadata fields they contain until the next successful read/save.

An explicit overwrite uses the disk revision at the time that request entered
the main process. If an earlier queued save changes it before the overwrite
runs, the overwrite also reports a conflict. The request does not gain blanket
permission to replace a later writer's work.

Writes go to a unique sibling temporary file, flush its contents, then rename
over the original. Immediately before replacement the app rechecks authorization
and the disk revision. It verifies the result afterward and never retries a
write over an unexpected result. Drafts and renderer exports use the same queue
and replacement mechanism; drafts do not create revision history.

## Finding and recovering history

Leave the existing **Backup** preference enabled to retain revision history.
On macOS, choose **File → Show Saved Revisions** in the native menu bar. It opens
the focused diagram's history when exactly one file is watched, otherwise the
history root. This command is not in the editor's web menu.

History is local to this app profile, under Electron's `userData/file-history`.
On macOS this is normally `~/Library/Application Support/draw.io/file-history`.
Windows/Linux users can open the corresponding profile folder manually. It is
not uploaded to GitHub or stored beside the diagram for cloud synchronization.

Each canonical file path has a SHA-256-named folder. Every attempted save that
reaches the revision check gets a distinct timestamp/UUID subfolder:

- `before.<extension>`: exact bytes on disk before this attempt, if any.
- `candidate.<extension>`: exact proposed bytes.
- `prepared.json`: original path, hashes and whether overwrite was requested.
- `committed.json`: present only after replacement and successful readback.
- `conflict.json`: identifies a stale base rejected before replacement.

Snapshots and records are created exclusively, flushed and made read-only. A
prepared attempt without `committed.json` is **not proof of a completed save**:
it may have failed, conflicted during staging, or been interrupted. The candidate
is still available for recovery. A failure writing history aborts replacement;
the legacy single `.bkp` file remains a separate best-effort recovery mechanism.
Explicit overwrite now preserves the overwritten bytes too.

To recover, copy a snapshot to another location, make the copy writable and open
it in draw.io. Compare it with the current diagram before choosing to replace
anything. Do not edit the archived snapshots. There is no automatic retention
limit in this first version: history uses disk space until you remove selected
old revision folders while the app is closed. Disabling Backup stops new history
and rolling backups; it does not remove existing history.

## Boundaries

The queue covers GUI save, draft and renderer-export requests handled by one
desktop main process. It does **not** coordinate external scripts, a second
computer, cloud synchronization or the separate command-line export path. Those
writers still need a shared writer protocol. In particular, keep the existing
external edit/publish queue for engineering diagrams on Drive.

Portable filesystem APIs do not provide an atomic compare-and-swap of a file's
contents. An uncoordinated external writer can still race in the interval
between the final revision check and rename. Readback can detect later changes
but cannot eliminate that interval. History is recovery, not a distributed lock.
File contents are flushed; this is not a guarantee against hardware failure,
power loss or unusual network-filesystem rename behavior.

Atomic replacement requires write access to the parent directory. File mode
bits are preserved, but custom ownership, ACLs and extended attributes are not
copied. Hard-linked files require Save As to avoid silently breaking their
shared identity. Authorized symlinks are followed to their canonical target;
the symlink itself is preserved. Relocating a file starts a new history bucket.

## Developing and trying this branch

Use Node 24 (minimum 22.12). Node tests do not require the editor submodule or
Electron download:

```sh
npm ci --omit=dev --ignore-scripts
node --test --test-concurrency=1 'src/test/*.test.js'
```

For a GUI trial, follow [Building for personal use](BUILDING_FOR_PERSONAL_USE.md),
initialize the pinned editor submodule, install development dependencies and run
`npm start`. Quit the official app first: its single-instance behavior can
otherwise send the new window to the official app. Use disposable diagrams for
initial testing. The installed official application is not changed by this source
branch. GUI launch/packaging must be validated separately from the Node tests.

This branch disables official auto-updates so a personal build retains its
changes. Always use `npm run sync -- disableUpdate`; plain `npm run sync` rewrites
that generated setting and enables updates again.
