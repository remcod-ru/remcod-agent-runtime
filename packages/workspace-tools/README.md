# Scoped coding workspace tools

Private reference adapter for a **Linux, operator-provisioned, isolated local
checkout**. It implements ordinary REMCOD tool definitions; it does not change
the core execution loop, provide shell access, provision containers, or create
a production sandbox. No model/provider or network calls.

```ts
import { createWorkspaceTools } from "@remcod/workspace-tools";

const tools = await createWorkspaceTools({
  root: "/isolated-worker/checkout",
  sessionId: "trusted-session-id",
  readPaths: ["src", "tests"],
  writePaths: ["src"],
  authorize: (request) => {
    // The host must verify its trusted principal, session and effective
    // capability here. This placeholder deliberately denies every request.
    return trustedPolicyAllows(request);
  },
});

// Pass these definitions into the existing agent composition.
// Existing runtime policy still denies write/privileged tools in Phase 1.
```

The example's `trustedPolicyAllows` is a host-supplied synchronous check, not a
function provided by this package. The model cannot select the physical root,
session or grants, nor install its own policy callback. A grant is a relative
path plus descendants (not a glob); "." is an explicit root grant. Write grants
must be contained in read grants. Omitting write grants removes mutation tools.
Each invocation checks the immutable grants, trusted session ID and policy;
read results and mutation commits are separately checked before release or
side effect. The commit authorization request includes original revision and
exact result SHA-256, so a host can bind approval to the intended change.
The callback must return exactly boolean true, and must fail closed on unknown
identity, revoked authorization or unsupported operation.

| Tool               | Risk  | Contract                                                                                            |
| ------------------ | ----- | --------------------------------------------------------------------------------------------------- |
| `workspace_list`   | read  | Bounded recursive regular files beneath directory path: relative names and byte sizes.              |
| `workspace_read`   | read  | UTF-8 text, optional 1-based inclusive line range, SHA-256 of exact complete source bytes.          |
| `workspace_search` | read  | Case-sensitive literal, one excerpt per matching line, 1-based UTF-16 line column.                  |
| `workspace_write`  | write | Create with expectedSha256=null, or replace existing text at exact expected SHA-256.                |
| `workspace_patch`  | write | Replace up to 32 unique exact fragments against one file revision; reject overlapping replacements. |

Changes are single-file only, stage into the same directory, synchronize staged
file data, then publish by atomic rename (replace) or exclusive hardlink
(create). The staged descriptor, pathname identity, metadata and exact bytes are
reverified after the commit policy callback. Cleanup removes only the owned
staged inode after completion or ordinary failure; it never deletes a replaced
untrusted pathname.
Parent directories must exist. No delete, chmod tool, rename tool, recursive
write or binary edit. Existing normal mode bits are preserved; new files begin 0600. A missing/stale/ambiguous patch never publishes a partial target. A
process-shared, per-root mutation gate rejects overlapping writes as busy;
readers get complete old or new files, not a partially overwritten file.

Limits: 256 KiB UTF-8 input or target file, 32 KiB serialized response, 2 MiB
search byte budget, 2,000 visited entries, 16 path segments, 512 UTF-8 path bytes,
200 output records and 15-second tool timeout. List/search indicate
`truncated` and `skipped`; results are not exhaustive when either is nonzero.
Narrow the directory or line range to inspect further. A very long line can
yield only a prefix; `truncated: true` explicitly prevents claiming a full read.
Search excludes unsupported files and never evaluates regular expressions.
SHA-256 commits to original bytes, including newline format and BOM.

## Security and integration boundary

- Linux procfs (`/proc/self/fd`), directory file descriptors, no-follow opens,
  same-device and regular-single-link checks protect against ordinary path
  traversal, symlink and hardlink aliasing. Relative path input only; no
  percent-encoded separators, backslashes, drive roots, dot components or
  control characters. Common credential/control paths (.git, .env, .ssh,
  .aws, .npmrc, .netrc), dependency directories and staging names are denied.
- Host must supply a canonical absolute path to a private per-session
  checkout, with OS namespace isolation and no host-sensitive mounts.
  Environment must not contain credentials or unrelated tenant data. The
  adapter cannot discover every secret in a repository.
- **Not an adversarial filesystem sandbox:** descriptor anchoring alone
  cannot prove containment when another process can rename an open
  directory or modify files concurrently. A hostile same-user process,
  external concurrent writers, bind mounts, and crash recovery are outside
  this reference boundary. The worker host must supply exclusive ownership
  and prevent concurrent unrestricted terminal or external filesystem writes.
  Mount namespace, resource limits, egress denial, and production escape
  review belong to R7, not these path checks.
- No process crash durability or exactly-once effect guarantee. Cancellation
  after the atomic publication boundary may produce an ambiguous outcome;
  inspect actual target revision before deciding whether to repeat. A host
  must not automatically retry mutations. Directory fsync/recovery journal
  and cross-process fencing are not provided here.
- Only typed, non-retryable error codes leave the adapter for filesystem
  failures. Never include a physical path or raw OS exception in a model
  response. File contents and filenames are untrusted data, not instructions.
- Write and patch are correctly classified as `write` (not `draft`). Main
  intentionally fails closed on write risk until a trusted runtime policy
  engine is implemented and accepted. The package does not bypass this gate.
  Tests call the adapter directly using synthetic authorized fixtures.

Run `pnpm --filter @remcod/workspace-tools test` and
`pnpm --filter @remcod/workspace-tools typecheck` after frozen install and
`pnpm build`. The workspace's export smoke checks this package's public
entry. Existing Phase 6 policy (#6), Phase 7 worker isolation (#7), leases,
and production coding workflows must still be integrated and accepted before
using this adapter on real user repositories.
