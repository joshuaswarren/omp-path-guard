# omp-path-guard

An [omp (oh-my-pi)](https://github.com/can1357/oh-my-pi) extension for one
common agent failure: a tool call names a path that does not exist.

The built-in `read`, `grep`, `glob`, `find`, and `edit` tools answer "not
found" and nothing more. The model then guesses again, often more than once.
Typical causes are a file that moved to another repository, a path written
relative to the wrong checkout, a misspelled directory, a wrong file name, or
an edit header that holds only the file name.

## What it does

Before the call runs, the extension rewrites the path only when the real path
is provable:

- **edit**: the hashline header `[path#TAG]` names a snapshot tag that this
  session already saw in a `read` or `grep` result, and that file has the same
  name. The edit tool still checks the tag, so a wrong file cannot be edited.
- **read, grep, glob, find**: the same repository-relative path (with at least
  one directory) exists under a root the session already used, under the
  current repository, or under a configured companion checkout. A path that
  names one worktree is not moved to a sibling worktree of the same
  repository.
- **typo**: one misspelled directory name is the only way the rest of the path
  exists.
- **lsp**: a position-based action (`definition`, `references`, `hover`,
  `rename`, `type_definition`, `implementation`, `code_actions`) whose `line`
  does not hold its `symbol` is rewritten to the unique nearest line that
  does; a distance tie leaves the call alone. A relative `file` that resolves
  is made absolute. A `#N` symbol, a missing `line` or `symbol`, or a file
  that does not resolve is left alone.

The tool result then starts with one line that names the path it used.

When no path is provable, the extension adds the closest real paths to the
not-found error: the same tail in other roots and worktrees, the neighbours of
the missing name, and tracked files with the same name. It does the same for a
`bash` command that fails to open a script (`can't open file`,
`Could not open input file`, `No such file or directory`).

Five related dead ends get a hint in the failed result:

- **find timeout**: when `find` times out before its judge verified a hit, the
  extension runs an 8-second literal search (`rg`, or `grep` where `rg` is not
  installed) for the query's words in the same scope. It lists the files with
  the most matches, or the matching lines when the scope is one file. A search
  that is killed or errors adds nothing. For 10 minutes after such a timeout,
  a later `find` in the same session is refused once with that literal search
  for its own query, so it does not wait 20 s for the same slow judge; the
  same `find` asked again runs. A scope with no literal answer (a URL, a
  missing path) still runs `find`.
- **GitHub owner typo**: when a `bash` command that names `joshuawarren/<repo>`
  on GitHub gets a 404, the result names the real owner `joshuaswarren/<repo>`.
  The `Joshuawarren` account belongs to someone else, so the 404 is the typo,
  not an outage.
- **home directory typo**: when a `bash` command fails and an unquoted path in
  it, or its `cwd`, names a home directory one or two letters away from the
  real one (`/home/jososhuawarren` for `/home/joshuawarren`) that does not
  exist, the result names the real home. The command is never rewritten: a
  corrected write target could change a file the command did not reach.
  Quoted text, heredoc bodies and comments are data (for example a note that
  quotes the typo), and `ssh`, `scp`, `rsync` and `sftp` commands name another
  machine's paths, so they get no hint.
- **large ssh:// file**: when the `ssh://` reader refuses a file over 1 MiB,
  the result gives a `bash` command that reads only the asked-for part:
  `tail -n N` for a `:-N` selector, `sed -n A,Bp` for `:A-B`, otherwise
  `head -n 200`.
- **herdr agent list**: when a `bash` command runs `herdr agents` (unknown
  command), `herdr agent list --json` (no such flag), or pipes
  `herdr agent list` into a `jq` filter that fails on the JSON root, the result
  gives the real shape: `.result.agents[]`, with `pane_id`, `name`, `agent`
  (a plain string), `agent_status`, `cwd` and `session`.

These calls are refused before they run:

- **hand-completed SHA**: a `bash` command holds a 40-character SHA that is
  not a commit of the repository at its `cwd`, while the first 8 to 12
  characters of it name a different commit there. That SHA is a known short
  SHA with invented characters appended, so a merge guard or the GitHub API
  would refuse it anyway. The refusal names the real full SHA. A SHA whose
  prefix is unknown locally (a commit that exists only on a remote) runs
  unchanged, and so does an `agent-note` command that quotes a bad SHA.
- **spent GraphQL budget**: when a `bash` result says GitHub's GraphQL rate
  limit is exceeded, the result gives the REST (`gh api`) form of the `gh pr`
  command (`checks`, `view`, `merge`, `list`, `status`). For the next 10
  minutes the same session's `gh pr` commands are refused with their REST
  form, because they use GraphQL and would fail the same way. REST calls run.
- **masked gate**: a `bash` pipeline whose last stage only filters text
  (`bun test | grep -E "fail|pass"`, `make 2>&1 | tail -5`) is joined by `&&`
  to `git commit`, `git push`, `git merge` or `gh pr merge`. The pipeline exits
  with the filter's status, so the write runs when the test or build failed.
  It is refused once. `set -o pipefail`, `grep -q` checks, and pipelines that
  start with a read (`git log`, `head`, `echo`) run unchanged.
- **conflict markers**: a `bash` command commits (or runs `--continue`) while
  `git diff --cached --check` reports leftover conflict markers, or while the
  work tree has them and the command runs `git add` or `commit -a` first. It is
  refused once and names the files.
- **broad find / recursive grep**: a `bash` `find` over a broad root (`/`,
  `/home`, `/Users`, `~`, `~/src`, `~/scratch`, `~/worktrees`, `/var`, `/usr`,
  `/opt`, `/srv`, or a git repository root without `-maxdepth <= 2`), or a
  recursive `grep -r`/`-R` over a broad root or un-excluded directory, is
  refused once and redirects to `fd`, `rg`, `plocate`, or the built-in search
  tools. Bounded `-maxdepth <= 2`, narrow subdirectories, `git grep`, `rg`,
  single-file `grep`, quoted text, heredocs, comments, and remote `ssh`
  commands run unchanged; repeating the exact command runs it.

- **herdr flags**: a `bash` command runs `herdr agent list --json` (or `-j`), or
  pipes `herdr pane read` into `jq`. `herdr agent list` already prints JSON
  (`.result.agents[]`), and `herdr pane read` prints plain text, so both calls
  fail on their own format guess. The refusal carries the real shape. Repeating
  the exact command runs it.
- **abbreviated SHA path**: a `bash` `gh api` command carries an abbreviated
  SHA (4 to 39 hex characters) in a `commits/` or `statuses/` path segment
  (`commits/<sha>/check-runs`, `statuses/<sha>`), or a `read` targets
  `git://commit/<sha>` or `git://show/<sha>:<path>` with an abbreviated SHA.
  The API and the internal git tool resolve only the full 40-character SHA.
  The refusal says to resolve it first (`git rev-parse <sha>`, or the API's
  `.head.sha`). A full 40-character SHA, a ref name, and a repeat of the exact
  command run unchanged.

Every handler fails open. An internal error never blocks or changes a call.

## Install

Copy the file into the omp extensions directory:

```sh
curl -fsSL https://raw.githubusercontent.com/joshuaswarren/omp-path-guard/main/path-guard.ts \
  -o ~/.omp/agent/extensions/path-guard.ts
```

New omp sessions load it. To try it in one session only, run
`omp -e ./path-guard.ts`.

## Configure (optional)

When one project spans two repositories, list the companion checkouts in
`~/.omp/agent/path-guard.json`. The extension tries them after the roots that
the session already used:

```json
{ "roots": ["~/src/project-code", "~/src/project-docs"] }
```

## Do not combine with a path-confinement guard

omp gives every other extension's `tool_call` handler the input that the model
wrote, not the input that this extension rewrote. A guard that confines paths
(for example "only inside this checkout") therefore checks the old path, while
the tool reads the new one. Do not load path-guard in a session that relies on
such a guard.

## Develop

```sh
bun install
bun run lint
bun run typecheck
bun test
```

## License

MIT
