// path-guard: an omp extension that removes the "guessed path" round trip.
//
// When a model calls read/grep/glob/find/edit with a path that does not exist,
// the built-in tools answer "not found" and nothing else, so the model guesses
// again. This extension:
//   1. rewrites the call before it runs when the real path is provable:
//      - edit: the hashline header `[path#TAG]` names a snapshot tag this
//        session already saw, and that file has the same name;
//      - read/grep/glob/find: the same repo-relative path (with a directory
//        part) exists under a root the session already used, the cwd repo,
//        or a configured companion checkout of another repository; or one
//        misspelled directory name is the only way the rest of the path exists;
//   2. otherwise appends the closest real paths to the not-found error, so the
//      next call can be right;
//   3. does the same for bash commands that fail to open a script file;
//   4. refuses a bash command whose full SHA is a known short SHA completed by
//      hand, and names the real commit.
// Every handler fails open: an internal error never blocks or alters a call.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

import type * as Zod from "@oh-my-pi/omptype/zod";

/** A content block of a tool result. Image blocks pass through untouched. */
interface Block {
	type: string;
	text?: string;
}

export interface ToolEvent {
	toolName: string;
	toolCallId: string;
	input: object;
}

export interface ToolResultEvent extends ToolEvent {
	content: Block[];
	isError: boolean;
}

export interface Ctx {
	cwd: string;
}

/** A rewritten input, or a refusal whose reason the model reads instead of a result. */
export type CallOutcome = { input: object } | { block: true; reason: string };

export interface ResultOutcome {
	content: Block[];
}

/** The part of omp's ExtensionAPI this extension uses. */
export interface Api {
	zod: typeof Zod;
	on(event: "tool_call", h: CallHandler): void;
	on(event: "tool_result", h: ResultHandler): void;
}

export type CallHandler = (e: ToolEvent, ctx: Ctx) => CallOutcome | undefined;

export type ResultHandler = (e: ToolResultEvent, ctx: Ctx) => ResultOutcome | undefined;

export interface GuardConfig {
	/** Companion checkouts of other repositories, tried after the roots the session used. `~` expands. */
	roots?: string[];
}

export interface Resolution {
	path: string;
	why: string;
}

const PATH_TOOLS = new Set(["read", "grep", "glob", "find"]);

/** lsp actions that address a symbol by line: a stale line only reaches symbol-not-found. */
const POSITION_ACTIONS = new Set(["definition", "references", "hover", "rename", "type_definition", "implementation", "code_actions"]);
const MAX_SUGGESTIONS = 6;
const MAX_TYPO_EDITS = 2;
const MAX_RECENT = 300;
const RECENT_ROOTS = 40;
const GIT_TIMEOUT_MS = 2000;

/** All git work one handler call may do; omp's own tool_call budget is 30 s. */
const HANDLER_BUDGET_MS = 4000;
const MAX_NOTICES = 100;
const MAX_LS_FILES = 400_000;
const NOT_FOUND = /not found|no such file|does not exist|ENOENT/i;
const SSH_CAP = /^ssh:\/\/: (\/\S+) exceeds the 1 MiB limit/;
const SSH_URL = /^ssh:\/\/([^/\s]+)\/.*?(?::(-\d+|\d+-\d+))?$/;
const REMOTE_HEAD_LINES = 200;
const SHELL_SAFE = /^[\w@%+=:,./~-]+$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const GLOB_CHARS = /[*?[\]{}]/;
const READ_SELECTOR = /^(.*?)((?::(?:raw|conflicts|img|-?\d[\d+,-]*-?(?::raw)?))+)$/;
const EDIT_HEADER = /^\[([^\]\n]+)#([0-9A-Fa-f]{4})\][ \t]*$/gm;
const SNAPSHOT_HEADER = /^\[([^\]\n]+)#([0-9A-F]{4})\]/gm;

const BASH_MISSING = [
	/can't open file '([^']+)'/g,
	/Could not open input file: (\S+)/g,
	/^(?:\/bin\/)?(?:bash|sh|zsh): (?:line \d+: )?([^\s:'"]+): No such file or directory/gm,
];

const FIND_TIMED_OUT = /find timed out after/;

// A cold whole-repository rg took over 4 s live; the find it follows already used 20 s.
const FALLBACK_TIMEOUT_MS = 8000;
const MAX_FALLBACK_FILES = 8;
const MAX_KEYWORDS = 8;
const QUERY_WORD = /[a-z0-9_][a-z0-9_.-]{3,}/g;
const STOPWORDS = new Set(["that", "this", "with", "from", "into", "where", "which", "what", "when", "does", "code", "file", "files"]);

/** A GitHub owner slug one letter short of `joshuaswarren`; the real `Joshuawarren` account is someone else's. */
const OWNER_TYPO = /(?:github\.com[:/]|\brepos\/|(?:^|\s)(?:-R|--repo)(?:\s+|=)['"]?|\bgh\s+repo\s+\w+\s+['"]?)joshuawarren\/([\w.-]+)/gi;
const GH_NOT_FOUND = /Not Found|HTTP 404|Could not resolve to a Repository|Repository not found/i;
const REMOTE_COMMAND = /(?:^|[\s;&|(])(?:ssh|scp|rsync|sftp)(?:\s|$)/;
const MAX_HOME_EDITS = 2;
const GRAPHQL_LIMIT = /GraphQL: API rate limit (?:already )?exceeded/i;
const REST_LIMIT = /API rate limit exceeded|secondary rate limit|HTTP 403[^\n]*rate limit/i;

// Any gh call backed by REST: `gh api` except graphql, run, pr checks, release.
const GH_REST = /\bgh\s+api\b(?!(?:\\\n|[^;&|\n])*\bgraphql\b)|\bgh\s+(?:run|release)\b|\bgh\s+pr\s+checks\b/;

/** The runnable segments of this command that reach GitHub REST through gh. */
const ghRestRuns = (command: string) =>
	shellRuns(command).flatMap(r => (r.code ? [r.text] : [])).filter(r => GH_REST.test(r));

// One gh pr command: its subcommand, then its arguments up to the next shell separator.
const GH_PR = /\bgh\s+pr\s+(checks|view|list|status|merge)\b([^;&|\n]*)/;
const GH_PR_NUMBER = /(?:^|\s)(?<!(?:--interval|-i|--limit|-L)\s+)['"]?(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/)?(\d+)['"]?(?=\s|$)/;
const GH_REPO_FLAG = /(?:^|\s)(?:-R|--repo)(?:\s+|=)['"]?([\w.-]+\/[\w.-]+)/;
const MERGE_SQUASH = /(?:^|\s)(?:--squash|-s)(?=\s|$)/;
const MERGE_REBASE = /(?:^|\s)(?:--rebase|-r)(?=\s|$)/;

// GitHub refills the GraphQL budget hourly; inside this window a gh pr retry fails the same way.
const GRAPHQL_HOLD_MS = 10 * 60_000;
const REST_HOLD_MS = 10 * 60_000;

// A judge that missed the 20 s find budget once in a session missed it on most later calls (65% of finds timed out, Nov 2026).
const FIND_HOLD_MS = 10 * 60_000;
const HERDR_LIST = /\bherdr\s+agent\s+list\b/;
const JQ_ROOT_ERROR = /jq: error \(at <stdin>:\d+\): Cannot (?:index|iterate over)/;

const HERDR_LIST_FORMAT =
	'`herdr agent list` already prints JSON, wrapped as {"id": "cli:agent:list", "result": {"agents": [...]}}. Filter with `.result.agents[]`; each agent has pane_id, name, agent (a plain string), agent_status, cwd and session.';

const FULL_SHA = /(?<![0-9a-fA-F])[0-9a-f]{40}(?![0-9a-fA-F])/g;

// Shared leading characters that make "same commit" certain; below 8 a remote-only commit could collide.
const SHA_PREFIXES = [12, 10, 8];
const NOTE_COMMAND = /(?:^|[\s;&|(/])agent-note(?:\s|$)/;

// One shell step that runs git stash. Group 1 holds git's global options (-C names the repository); group 2 the subcommand and its arguments.
const STASH_STEP = /^(?:\w+=\S*\s+)*git((?:\s+(?:-[Cc]\s+\S+|--[\w-]+(?:=\S+)?))*)\s+stash\b\s*(.*)$/;
const STASH_UNTRACKED = /^(?:-u|-a|--include-untracked|--all)$/;

// A git step that changes the repository or its working tree; group 1 holds git's global options.
const GIT_WRITE =
	/^(?:\w+=\S*\s+)*git((?:\s+(?:-[Cc]\s+\S+|--[\w-]+(?:=\S+)?))*)\s+(?:sparse-checkout|reset|checkout|switch|clean|stash|commit|push|merge|rebase|rm|restore|add|mv|cherry-pick|revert|pull|am|apply|worktree|branch|tag)\b/;

export function expandHome(p: string): string {
	if (p === "~") return homedir();

	return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

export function toAbs(p: string, cwd: string): string {
	const e = expandHome(p);

	return normalize(isAbsolute(e) ? e : resolve(cwd, e));
}

/** The unique 1-based line nearest `line` whose text holds `symbol`; undefined when none or the nearest two tie. */
export function nearestSymbolLine(lines: string[], line: number, symbol: string): number | undefined {
	let best = Number.POSITIVE_INFINITY;
	let bestAt = -1;
	let ties = 0;

	for (const [i, text] of lines.entries()) {
		if (!text.includes(symbol)) continue;
		const d = Math.abs(i + 1 - line);

		if (d < best) {
			best = d;
			bestAt = i;
			ties = 1;
		} else if (d === best) ties++;
	}

	return ties === 1 ? bestAt + 1 : undefined;
}

/** A single local path: no internal URL scheme, no `;` path list. */
function isLocalPath(p: string): boolean {
	return p.trim() !== "" && !SCHEME.test(p) && !p.includes(";") && !p.includes("\n");
}

/** Dice coefficient over character bigrams, case-insensitive. */
export function similarity(a: string, b: string): number {
	const x = a.toLowerCase();
	const y = b.toLowerCase();

	if (x === y) return 1;

	if (x.length < 2 || y.length < 2) return 0;
	const grams = new Map<string, number>();

	for (let i = 0; i < x.length - 1; i++) grams.set(x.slice(i, i + 2), (grams.get(x.slice(i, i + 2)) ?? 0) + 1);
	let hit = 0;

	for (let i = 0; i < y.length - 1; i++) {
		const g = y.slice(i, i + 2);
		const n = grams.get(g) ?? 0;

		if (n > 0) {
			hit++;
			grams.set(g, n - 1);
		}
	}

	return (2 * hit) / (x.length + y.length - 2);
}

/** Case-insensitive Levenshtein distance. */
export function editDistance(a: string, b: string): number {
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	let prev = Array.from({ length: y.length + 1 }, (_, j) => j);

	for (let i = 1; i <= x.length; i++) {
		const row = [i];

		for (let j = 1; j <= y.length; j++) {
			row.push(Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1)));
		}

		prev = row;
	}

	return prev[y.length];
}

/**
 * Wall-clock end of the current handler's git budget; omp blocks a tool call whose tool_call handler
 * stalls. Each handler resets it; a direct PathGuard caller keeps the last value.
 */
let gitDeadline = Number.POSITIVE_INFINITY;

/** A git answer, or `answered: false` when the budget skipped the call or its timeout killed it. */
interface GitAnswer {
	answered: boolean;
	out?: string;
}

function git(args: string[], cwd: string, anyStatus = false): GitAnswer {
	const left = gitDeadline - Date.now();

	if (left <= 0) return { answered: false };

	try {
		const r = spawnSync("git", ["-c", "core.fsmonitor=false", "-C", cwd, ...args], {
			encoding: "utf8",
			timeout: Math.min(GIT_TIMEOUT_MS, left),
			maxBuffer: 64 * 1024 * 1024,
		});

		if (r.error || r.signal) return { answered: false };

		return { answered: true, out: r.status === 0 || anyStatus ? r.stdout : undefined };
	} catch {
		return { answered: false };
	}
}

/** Run git once per key; cache only real answers so a skipped or killed call is retried later. */
function cachedGit<T>(cache: Map<string, T | null>, key: string, args: string[], parse: (out: string) => T | null) {
	if (!cache.has(key)) {
		const r = git(args, key);

		if (!r.answered) return undefined;
		cache.set(key, r.out === undefined ? null : parse(r.out));
	}

	return cache.get(key) ?? undefined;
}

function isDir(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function listDir(p: string): string[] {
	try {
		return readdirSync(p);
	} catch {
		return [];
	}
}

export function nearestExisting(abs: string): string {
	let d = abs;

	while (!existsSync(d)) {
		const up = dirname(d);

		if (up === d) return d;
		d = up;
	}

	return d;
}

/** `abs` with its existing parents resolved through symlinks, as git reports roots. */
function realOf(abs: string): string {
	const existing = nearestExisting(abs);

	try {
		return join(realpathSync(existing), relative(existing, abs));
	} catch {
		return abs;
	}
}

function within(root: string, abs: string): boolean {
	return abs === root || abs.startsWith(root.endsWith(sep) ? root : root + sep);
}

export function loadConfig(z: typeof Zod, file = join(homedir(), ".omp", "agent", "path-guard.json")): GuardConfig {
	try {
		const parsed = z.object({ roots: z.array(z.string()).optional() }).safeParse(JSON.parse(readFileSync(file, "utf8")));

		return parsed.success ? parsed.data : {};
	} catch {
		return {};
	}
}

/** Per-session memory of real paths and snapshot tags, plus the path logic. */
export class PathGuard {
	/** Snapshot tag -> every file seen with it; identical copies in two worktrees share a tag. */
	readonly tags = new Map<string, Set<string>>();
	readonly recent: string[] = [];
	#top = new Map<string, string | null>();
	#common = new Map<string, string | null>();
	#worktrees = new Map<string, string[] | null>();
	#files = new Map<string, string[] | null>();
	#configRoots: string[];

	constructor(config: GuardConfig = {}) {
		this.#configRoots = (config.roots ?? []).map(expandHome).filter(isDir);
	}

	remember(abs: string): void {
		const i = this.recent.indexOf(abs);

		if (i >= 0) this.recent.splice(i, 1);
		this.recent.push(abs);

		if (this.recent.length > MAX_RECENT) this.recent.shift();
	}

	/**
	 * Record `[path#TAG]` snapshot headers from a successful result. Only files the
	 * agent read or edited count as recent; a wide grep must not reorder the roots.
	 */
	rememberSnapshots(text: string, cwd: string, focused: boolean): void {
		for (const m of text.matchAll(SNAPSHOT_HEADER)) {
			if (SCHEME.test(m[1])) continue;
			const abs = toAbs(m[1], cwd);
			const tag = m[2].toUpperCase();
			this.tags.set(tag, (this.tags.get(tag) ?? new Set<string>()).add(abs));

			if (focused) this.remember(abs);
		}
	}

	gitTop(dir: string): string | undefined {
		const existing = nearestExisting(dir);
		const start = isDir(existing) ? existing : dirname(existing);

		return cachedGit(this.#top, start, ["rev-parse", "--show-toplevel"], out => out.trim() || null);
	}

	/** The shared git directory: equal for every worktree of one repository. */
	repoOf(root: string): string | undefined {
		return cachedGit(this.#common, root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], out => out.trim() || null);
	}

	worktrees(root: string): string[] {
		const list = cachedGit(this.#worktrees, root, ["worktree", "list", "--porcelain"], out =>
			out
				.split("\n")
				.filter(l => l.startsWith("worktree "))
				.map(l => l.slice(9))
				.filter(isDir),
		);

		return list ?? [];
	}

	files(root: string): string[] {
		const list = cachedGit(this.#files, root, ["ls-files", "-z"], out => {
			const all = out.split("\0").filter(Boolean);

			return all.length <= MAX_LS_FILES ? all : null;
		});

		return list ?? [];
	}

	/** Roots in trust order: roots of recently used files, the cwd repo, configured companion roots. */
	roots(cwd: string): string[] {
		const out: string[] = [];

		const add = (r: string | undefined) => {
			if (r && !out.includes(r)) out.push(r);
		};

		for (let i = this.recent.length - 1; i >= Math.max(0, this.recent.length - RECENT_ROOTS); i--) {
			add(this.gitTop(dirname(this.recent[i])));
		}

		add(this.gitTop(cwd));

		for (const r of this.#configRoots) add(this.gitTop(r) ?? r);

		return out;
	}

	/** The root an absolute path was written against, and the path below it. */
	anchor(raw: string, roots: string[]) {
		const e = expandHome(raw);

		if (!isAbsolute(e)) return { root: undefined, tail: normalize(e).replace(/^(\.\/)+/, "") };
		const abs = realOf(normalize(e));
		const all = [...roots, ...roots.flatMap(r => this.worktrees(r))];

		const root =
			all.filter(r => within(r, abs)).sort((a, b) => b.length - a.length)[0] ?? this.gitTop(nearestExisting(abs));

		if (!root || !within(root, abs) || root === abs) return undefined;

		return { root, tail: relative(root, abs) };
	}

	/** Existing `<root>/<tail>` paths: trusted roots first, then the roots' other worktrees. */
	relocations(raw: string, cwd: string) {
		const roots = this.roots(cwd);
		const at = this.anchor(raw, roots);

		if (!at || at.tail.startsWith("..")) return { root: undefined, tail: "", trusted: [], others: [] };
		const trusted = roots.map(r => join(r, at.tail)).filter(existsSync);

		const others = roots
			.flatMap(r => this.worktrees(r))
			.map(r => join(r, at.tail))
			.filter(p => !trusted.includes(p) && existsSync(p));

		return { root: at.root, tail: at.tail, trusted, others: [...new Set(others)] };
	}

	/** Fix one misspelled directory segment when the rest of the path then exists. */
	segmentRepairs(abs: string): string[] {
		const parent = nearestExisting(abs);

		if (parent === abs || !isDir(parent)) return [];
		const rest = relative(parent, abs).split(sep);

		if (rest.length < 2) return [];
		const [missing, ...tailParts] = rest;

		return listDir(parent)
			// A typo is at most two edits; a renamed or truncated directory is a different place.
			.filter(name => editDistance(name, missing) <= MAX_TYPO_EDITS)
			.map(name => join(parent, name, ...tailParts))
			.filter(existsSync);
	}

	/** Closest real paths for a missing path, best first. */
	suggest(raw: string, cwd: string): string[] {
		const abs = toAbs(raw, cwd);
		const name = basename(abs);
		const out: string[] = [];

		const add = (p: string) => {
			if (!out.includes(p) && p !== abs) out.push(p);
		};

		const { trusted, others } = this.relocations(raw, cwd);
		[...trusted, ...others.slice(0, 3)].forEach(add);
		this.segmentRepairs(abs).forEach(add);

		for (const p of [...this.recent].reverse()) if (basename(p) === name) add(p);
		const parent = nearestExisting(abs);
		const missingSeg = relative(parent, abs).split(sep)[0];

		if (missingSeg && isDir(parent)) {
			listDir(parent)
				.map(n => ({ n, s: similarity(n, missingSeg) }))
				.filter(x => x.s >= 0.45)
				.sort((a, b) => b.s - a.s)
				.slice(0, 4)
				.forEach(x => add(join(parent, x.n)));
		}

		const root = this.gitTop(parent);

		if (root && out.length < MAX_SUGGESTIONS) {
			const want = relative(root, realOf(abs));
			this.files(root)
				.filter(f => basename(f) === name || similarity(basename(f), name) >= 0.7)
				.map(f => ({ f, s: similarity(f, want) + (basename(f) === name ? 0.5 : 0) }))
				.sort((a, b) => b.s - a.s)
				.slice(0, 4)
				.forEach(x => add(join(root, x.f)));
		}

		return out.slice(0, MAX_SUGGESTIONS);
	}

	/** A provable replacement for a missing read/grep/glob/find path, or undefined. */
	resolve(raw: string, cwd: string): Resolution | undefined {
		const abs = toAbs(raw, cwd);

		if (existsSync(abs)) return undefined;
		const e = expandHome(raw);

		if (!isAbsolute(e)) {
			// Leave a unique in-repo suffix to the read tool's own suffix match.
			const root = this.gitTop(cwd);
			const t = normalize(e);

			if (root && this.files(root).some(f => f === t || f.endsWith(`/${t}`))) return undefined;
		}

		const { root, tail, trusted } = this.relocations(raw, cwd);
		// A relative path was written against the cwd repository; its other worktrees are other branches.
		const baseRepo = this.repoOf(root ?? this.gitTop(cwd) ?? cwd);
		const repos = trusted.map(p => this.repoOf(this.gitTop(p) ?? p));
		// Every repository must be known: an unanswered or non-git lookup proves nothing.
		const known = baseRepo !== undefined && repos.every(r => r !== undefined);
		const elsewhere = trusted.filter((_, i) => repos[i] !== baseRepo);
		const otherRepos = new Set(repos.filter(r => r !== baseRepo));

		// A bare file name (AGENTS.md, README.md) means a different file in every repository.
		// Rewrite only when one other repository has the path; its most recently used root wins.
		if (known && tail.includes(sep) && otherRepos.size === 1) {
			return { path: elsewhere[0], why: `same path under ${this.gitTop(elsewhere[0]) ?? "a known root"}` };
		}

		const fixed = this.segmentRepairs(abs);

		if (fixed.length === 1) return { path: fixed[0], why: "one misspelled directory name corrected" };

		return undefined;
	}

	/** Rewrite edit headers whose path is missing but whose snapshot tag proves the file. */
	resolveEdit(patch: string, cwd: string) {
		const changes: Array<[string, string]> = [];

		const out = patch.replace(EDIT_HEADER, (line, p: string, tag: string) => {
			if (SCHEME.test(p) || existsSync(toAbs(p, cwd))) return line;
			const want = normalize(expandHome(p)).replace(/^(\.\/)+/, "");

			// The tag names files this session saw. Identical copies share a tag, so only a single
			// existing file with that tag and this file name is proof.
			const matches = [...(this.tags.get(tag.toUpperCase()) ?? [])].filter(
				f => basename(f) === basename(want) && existsSync(f),
			);

			const hit = matches.length === 1 ? matches[0] : undefined;

			if (!hit) return line;
			changes.push([p, hit]);

			return `[${hit}#${tag}]`;
		});

		return { patch: out, changes };
	}
}

function splitSelector(raw: string, cwd: string) {
	if (existsSync(toAbs(raw, cwd))) return { base: raw, sel: "" };
	const m = READ_SELECTOR.exec(raw);

	return m ? { base: m[1], sel: m[2] } : { base: raw, sel: "" };
}

function formatSuggestions(missing: string, list: string[]): string {
	if (list.length === 0) {
		return `[path-guard] '${missing}' does not exist and no close match was found. List the parent directory before the next call.`;
	}

	return [
		`[path-guard] '${missing}' does not exist. Closest real paths:`,
		...list.map(p => `- ${p}`),
		"Use one of these exact paths; do not guess another.",
	].join("\n");
}

/** Literal search words for a find call: its grep_keywords first, then the longer query words. */
export function findKeywords(query: string, extra: string[]): string[] {
	const words = (query.toLowerCase().match(QUERY_WORD) ?? []).filter(w => !STOPWORDS.has(w));

	const given = extra.flatMap(k => (k.trim().length >= 3 ? [k.trim()] : []));

	return [...new Set([...given, ...words])].slice(0, MAX_KEYWORDS);
}

/** A search's stdout; `null` when the program is not installed, undefined when it gave no usable answer. */
function stdoutOf(cmd: string, args: string[]): string | null | undefined {
	try {
		const r = spawnSync(cmd, args, { encoding: "utf8", timeout: FALLBACK_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });

		if (r.error && "code" in r.error && r.error.code === "ENOENT") return null;

		if (r.error || r.signal) return undefined;

		// Exit 1 is "no match"; exit 2 is an error, and a partial ranking would mislead.
		return (r.status ?? 2) > 1 ? undefined : r.stdout;
	} catch {
		return undefined;
	}
}

/** rg, or grep only where rg is not installed: a grep after an rg timeout would only be slower. */
function search(rgArgs: string[], grepArgs: string[]): string | undefined {
	const rg = stdoutOf("rg", rgArgs);

	return (rg === null ? stdoutOf("grep", grepArgs) : rg) ?? undefined;
}

/**
 * Files under `root` ranked by case-insensitive literal matches of `keywords`, or undefined when
 * the search gave no answer inside the budget (a killed search proves nothing).
 */
export function lexicalMatches(root: string, keywords: string[]): { path: string; hits: number }[] | undefined {
	const patterns = keywords.flatMap(k => ["-e", k]);

	const out = search(
		["--count-matches", "--with-filename", "-i", "-F", "--no-messages", "--max-filesize", "4M", ...patterns, "--", root],
		["-rIciH", "-F", ...patterns, "--", root],
	);

	if (out === undefined) return undefined;

	return out
		.split("\n")
		.flatMap(line => {
			const cut = line.lastIndexOf(":");
			const hits = Number(line.slice(cut + 1));

			return cut > 0 && hits > 0 ? [{ path: line.slice(0, cut), hits }] : [];
		})
		.sort((a, b) => b.hits - a.hits || a.path.localeCompare(b.path))
		.slice(0, MAX_FALLBACK_FILES);
}

/** The first matching lines of one file, as `L<n>: text`; undefined when the search gave no answer. */
export function lexicalLines(file: string, keywords: string[]): string[] | undefined {
	const patterns = keywords.flatMap(k => ["-e", k]);
	const max = String(MAX_FALLBACK_FILES);
	const out = search(["-n", "-i", "-F", "--no-messages", "--max-count", max, ...patterns, "--", file], ["-n", "-i", "-F", "-m", max, ...patterns, "--", file]);

	return out?.split("\n").flatMap(line => {
		const cut = line.indexOf(":");

		return cut > 0 ? [`L${line.slice(0, cut)}: ${line.slice(cut + 1).trim().slice(0, 160)}`] : [];
	});
}

/** `entries` are ranked files for a directory scope, or matching lines for a file scope. */
function formatFallback(root: string, keywords: string[], entries: string[], isFile: boolean): string {
	const words = keywords.map(k => `'${k}'`).join(", ");
	const where = isFile ? `'${root}'` : `any file under '${root}'`;

	if (entries.length === 0) {
		return `[path-guard] find timed out, and ${where} contains none of ${words}. Use grep with another literal or a narrower path; do not repeat the same find.`;
	}

	return [
		isFile
			? `[path-guard] find timed out before its judge finished. Lines of '${root}' with ${words}:`
			: `[path-guard] find timed out before its judge finished. Files under '${root}' with the most literal matches of ${words}:`,
		...entries.map(e => `- ${e}`),
		"Read or grep these next. They match the words, not the meaning; do not repeat the same find.",
	].join("\n");
}

/** The real owner for each `joshuawarren/<repo>` GitHub slug in a command. */
export function ownerTypoHints(command: string): string[] {
	const repos = new Set([...command.matchAll(OWNER_TYPO)].map(m => m[1]));

	return [...repos].map(
		repo =>
			`[path-guard] 'joshuawarren/${repo}' names the wrong GitHub owner. This fleet's repositories live under 'joshuaswarren' (with an s): use 'joshuaswarren/${repo}'. A GitHub 404 for that slug is the typo, not a GitHub outage.`,
	);
}

/** The real shape of `herdr agent list` after a command that guessed its subcommand, flag or JSON root. */
export function herdrHints(command: string, text: string): string[] {
	const guessed =
		(/\bherdr\s+agents\b/.test(command) && /unknown command: agents/.test(text)) ||
		(HERDR_LIST.test(command) && /usage: herdr agent list/.test(text)) ||
		(HERDR_LIST.test(command) && JQ_ROOT_ERROR.test(text) && !command.includes(".result.agents"));

	return guessed ? [`[path-guard] ${HERDR_LIST_FORMAT}`] : [];
}

/** A herdr command that guesses a flag or a format before it runs: `agent list --json` (it already prints JSON) and `pane read` piped into jq (plain text). */
export function herdrHold(command: string): string | undefined {
	if (/\bherdr\s+agent\s+list\b[^;&|\n]*\s(?:--json|-j)(?![\w-])/.test(command))
		return `--json (or -j) is not a herdr agent list flag. ${HERDR_LIST_FORMAT} Drop the flag and filter the JSON, or repeat this command if you mean it.`;

	if (/\bherdr\s+pane\s+read\b[^;&|\n]*(?:\|[^;&|\n]*)*\|\s*jq\b/.test(command))
		return "`herdr pane read` emits plain text, not JSON: a jq pipe only fails with a parse error. Read the text directly, or repeat this command if you mean it.";

	return undefined;
}

/** Objects that git's error lines name but this clone does not hold: the clone may lag its remote. */
export function missingCommitHints(command: string, text: string, cwd: string): string[] {
	// Only git's own errors name its objects. -C, --git-dir, --work-tree, GIT_DIR, any cd or pushd, and a
	// remote or container wrapper point git at another repository than cwd, so cwd cannot answer for it.
	if (!/\bgit\s/.test(command) || /\s(?:-C|--chdir|--git-dir|--work-tree)|\bGIT_(?:DIR|WORK_TREE)=|\bcore\.worktree=|\b(?:cd|pushd|ssh|docker|podman|kubectl|pct)\s/.test(command)) {
		return [];
	}

	// Only git's missing-object phrasings, so another step's "error: checksum f47ac10 mismatch" is not read as one.
	const errors = text
		.split("\n")
		.filter(l => /bad object|not a valid (?:object|commit) name|invalid object name|unknown revision|ambiguous argument|bad revision|no such commit/i.test(l));

	// A digit and a letter tell a SHA from a number (1764250000) or a word (defaced); a dash or slash marks a UUID or path part.
	const shas = [...new Set(errors.flatMap(l => l.match(/(?<![\w/-])[0-9a-f]{7,40}(?![\w/-])/g) ?? []))]
		.filter(s => /\d/.test(s) && /[a-f]/.test(s))
		.slice(0, 3);

	const top = shas.length > 0 ? git(["rev-parse", "--show-toplevel"], cwd).out?.trim() : undefined;

	if (!top) return [];

	return shas.flatMap(sha => {
		// Empty output: no object of any type starts with these characters (an ambiguous prefix lists several).
		const known = git(["rev-parse", `--disambiguate=${sha}`], top);

		return known.answered && known.out?.trim() === ""
			? [
					`[path-guard] '${sha}' names no object in the clone at '${top}'; the clone may lag its remote. Fetch first (git fetch origin, or git fetch origin ${sha}) and retry; do not treat this clone as current until it has the object.`,
				]
			: [];
	});
}

/** The REST (`gh api`) form of a GraphQL-backed `gh pr` command; REST has a separate budget. */
export function restFallback(command: string): string | undefined {
	const m = GH_PR.exec(command);

	if (!m) return undefined;
	const [, sub, args] = m;
	const repo = `repos/${GH_REPO_FLAG.exec(args)?.[1] ?? "{owner}/{repo}"}`;
	const pr = `${repo}/pulls/${GH_PR_NUMBER.exec(args)?.[1] ?? "<number>"}`;

	switch (sub) {
		case "checks":
			return `gh api ${repo}/commits/$(gh api ${pr} --jq .head.sha)/check-runs --jq '.check_runs[] | [.name, .status, .conclusion] | @tsv'`;
		case "view":
			return `gh api ${pr}`;
		case "merge": {
			// Auto-merge exists only in GraphQL; a PUT to /merge would do the opposite of --disable-auto.
			if (/(?:^|\s)--(?:disable-)?auto(?=\s|$)/.test(args)) return undefined;
			const method = MERGE_SQUASH.test(args) ? "squash" : MERGE_REBASE.test(args) ? "rebase" : "merge";

			return `gh api -X PUT ${pr}/merge -f merge_method=${method} -f sha=<full head SHA from gh api ${pr} --jq .head.sha>`;
		}

		default:
			return `gh api '${repo}/pulls?state=open&per_page=50' --jq '.[] | [.number, .head.ref, .title] | @tsv'`;
	}
}

/**
 * Each 40-hex SHA in `command` that is no commit of the repository at `cwd` although its first 8 to 12
 * characters name a different commit there: a known short SHA completed with invented characters.
 * Pairs of [invented, real]. A SHA whose prefix is unknown locally (a remote-only commit) is left alone.
 */
export function inventedShas(command: string, cwd: string): [string, string][] {
	if (NOTE_COMMAND.test(command)) return [];
	const found: [string, string][] = [];

	for (const sha of new Set(command.match(FULL_SHA) ?? [])) {
		const self = git(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], cwd);

		if (!self.answered || self.out !== undefined) continue;

		for (const n of SHA_PREFIXES) {
			const r = git(["rev-parse", "--verify", "--quiet", `${sha.slice(0, n)}^{commit}`], cwd);

			if (!r.answered) break;
			const real = r.out?.trim();

			if (real) {
				if (real !== sha) found.push([sha, real]);

				break;
			}
		}
	}

	return found;
}

/**
 * The lines of `command` that write to GitHub: a gh comment, review, merge, create or edit, a gh api call
 * with fields or a non-GET method, or a curl to GitHub that sends data. A wrong SHA there is accepted or
 * fails late; a read fails at once and does no harm.
 */
export function remoteWrites(command: string): string {
	const gh = /\bgh\s+(?:(?:pr|issue)\s+(?:comment|review|merge|create|edit|close)|release\s+create)\b/;
	const api = /\bgh\s+api\b.*\s(?:-[fF]|--field|--raw-field|--input|-X\s*(?!GET\b)[A-Z]|--method[=\s]+(?!GET\b)[A-Z])/;
	const sends = /\s(?:-d|--data[\w-]*|-T|--upload-file|-X\s*(?!GET\b)[A-Z]|--request[=\s]+(?!GET\b)[A-Z])/;

	// gh api -X GET sends its fields as query parameters: a read.
	const read = /\s(?:-X\s*GET\b|--method[=\s]+GET\b)/;

	return command
		.split("\n")
		.filter(l => gh.test(l) || (api.test(l) && !read.test(l)) || (/\bcurl\b/.test(l) && /github/.test(l) && sends.test(l)))
		.join("\n");
}

/** Each 40-hex SHA in `text` that `known` does not accept and that is no commit of the repository at `cwd`. */
export function unseenShas(text: string, cwd: string, known: (sha: string) => boolean): string[] {
	const shas = [...new Set(text.match(FULL_SHA) ?? [])].filter(sha => !known(sha));

	// Outside a work tree no SHA can be checked, so none is refused.
	if (NOTE_COMMAND.test(text) || shas.length === 0 || git(["rev-parse", "--is-inside-work-tree"], cwd).out?.trim() !== "true") return [];

	return shas.filter(sha => {
		const local = git(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], cwd);

		return local.answered && local.out === undefined;
	});
}

/**
 * Each `<home parent>/<name>` in `text` whose whole component is one or two edits from the user name
 * and does not exist (`/home/jososhuawarren` for `/home/joshuawarren`): no file can live there.
 */
export function homeTypos(text: string, home = homedir()): string[] {
	const parent = dirname(home);
	const user = basename(home);

	if (parent === "/" || text === "") return [];
	const escaped = parent.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	const names = [...text.matchAll(new RegExp(`(?<![\\w.~-])${escaped}/([^/\\s'"\`;|&()<>:]+)`, "g"))].map(m => m[1]);

	return [
		...new Set(
			names.flatMap(name =>
				name === user || editDistance(name, user) > MAX_HOME_EDITS || existsSync(join(parent, name)) ? [] : [join(parent, name)],
			),
		),
	];
}

interface ShellRun {
	text: string;
	/** False for quoted text, heredoc bodies and comments: data, not a path the command opens. */
	code: boolean;
}

/** `command` cut into unquoted code and quoted/heredoc/comment data; joining the runs gives it back. */
export function shellRuns(command: string): ShellRun[] {
	const runs: ShellRun[] = [];
	let start = 0;
	let quote = "";

	const cut = (end: number, code: boolean) => {
		if (end > start) runs.push({ text: command.slice(start, end), code });
		start = end;
	};

	for (let i = 0; i < command.length; i++) {
		const c = command[i];

		if (quote !== "") {
			if (c === "\\" && quote === '"') i++;
			else if (c === quote) {
				cut(i + 1, false);
				quote = "";
			}

			continue;
		}

		if (c === "\\") i++;
		else if (c === "'" || c === '"') {
			cut(i, true);
			quote = c;
		} else if (command.startsWith("<<", i) || (c === "#" && (i === 0 || /\s/.test(command[i - 1])))) {
			cut(i, true);
			cut(command.length, false);

			return runs;
		}
	}

	cut(command.length, quote === "");

	return runs;
}

interface StashStep {
	/** The directory git runs in, after cd and -C. */
	dir: string;
	/** push saves the tree; pop is a pop or apply that names no stash, so it takes stash@{0}, whoever saved it. */
	act: "push" | "pop" | "other";
	/** The push also saves untracked files. */
	untracked: boolean;
	/** git status before the command predicts what this push saves: no pathspec, and no earlier step that may change files. */
	predictable: boolean;
	/** git prints nothing for this push, so its output cannot say what it saved. */
	quiet: boolean;
}

/** Whether stash push arguments name only options and a message, so the push saves the whole tree. */
function wholeTreePush(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "-m" || args[i] === "--message") i++;
		else if (args[i] === "--" || !args[i].startsWith("-")) return false;
	}

	return true;
}

interface ShellStep {
	/** The step's code: quoted text masked as '', redirects and subshell brackets dropped. */
	text: string;
	/** The separator after the step: &&, ||, ;, |, a newline, or "" at the end. */
	next: string;
}

/** `command` cut into steps at &&, ||, ;, | and newlines; quoted text is data, never a separator. */
export function shellSteps(command: string): ShellStep[] {
	const parts = shellRuns(command)
		.map(r => (r.code ? r.text : " '' "))
		.join("")
		.split(/(&&|\|\||[;|\n])/);

	const steps: ShellStep[] = [];

	for (let i = 0; i < parts.length; i += 2) {
		const text = parts[i]
			.replace(/\s*\d*[<>]+&?\s*\S+/g, "")
			.trim()
			.replace(/^[({]\s*|\s*[)}]$/g, "");

		steps.push({ text, next: parts[i + 1] ?? "" });
	}

	return steps;
}

/**
 * A cd to a directory that does not exist yet, not joined by && to the git write after it: if the cd
 * fails, that git write runs in the previous directory. Returns the missing directory, the git step,
 * and the directory it would run in.
 */
export function unguardedCd(command: string, cwd: string): [string, string, string] | undefined {
	const steps = shellSteps(command);

	if (/^set\s+(?:-[a-z]*e|-o\s+errexit)/.test(steps[0]?.text ?? "")) return undefined;
	let dir = cwd;
	let failedCd: string | undefined;
	let skipping = false;
	let before = "";

	for (const { text, next } of steps) {
		const skipped = skipping && before === "&&";
		before = next;

		if (skipped) continue;
		skipping = false;
		const cd = /^cd(?:\s+(\S+))?$/.exec(text);

		// A quoted, variable, or option target (cd "$X", cd $X, cd -) cannot be checked before the command runs.
		if (cd?.[1] && /^-|''|[$`]/.test(cd[1])) return undefined;

		if (cd) {
			const target = toAbs(cd[1] ?? homedir(), dir);
			skipping = !existsSync(target);
			failedCd = skipping ? target : undefined;
			dir = skipping ? dir : target;
			continue;
		}

		if (!failedCd) continue;

		if (/^(?:exit|return)\b/.test(text)) return undefined;
		const write = GIT_WRITE.exec(text);

		if (write && !/-C\s/.test(write[1])) return [failedCd, text, dir];
	}

	return undefined;
}

// Wrappers and assignments that may precede a command: `env X=1 git push`, `sudo git commit`.
const PREFIX = String.raw`^(?:(?:env|sudo|command|nice|nohup|time)\s+(?:-\S+\s+)*|\w+=\S*\s+)*`;
const GIT_OPTS = String.raw`git((?:\s+(?:-[Cc]\s+\S+|--[\w-]+(?:=\S+)?))*)`;

// A last pipeline stage that passes text through and exits 0 whatever the first stage did.
const FILTER_STAGE = new RegExp(`${PREFIX}(?:head|tail|tee|cat|sort|uniq|wc|cut|sed|column|less|more|tr|nl)(?=\\s|$)`);

// grep is a check unless it inverts or shows several kinds of line: `grep -E "fail|pass"` matches the failure too.
const GREP_STAGE = new RegExp(`${PREFIX}(?:grep|egrep|rg)(?=\\s|$)`);
const QUIET_GREP = /\s(?:-[a-zA-Z]*q[a-zA-Z]*|--quiet|--silent)(?=\s|$)/;
const INVERT_GREP = /\s(?:-[a-zA-Z]*v[a-zA-Z]*|--invert-match)(?=\s|$)/;
const ALTERNATION = /(["'])(?:(?!\1)[^\n])*\|(?:(?!\1)[^\n])*\1/;

// jq without -e and awk without exit print text and exit 0.
const PRINT_STAGE = new RegExp(`${PREFIX}(?:jq|awk)(?=\\s|$)`);

const READ_STAGE = new RegExp(
	`${PREFIX}(?:echo|printf|cat|ls|pwd|date|true|head|tail|grep|rg|wc|find|jq|command\\s+-v|${GIT_OPTS}\\s+(?:log|status|diff|show|rev-parse|rev-list|branch|ls-files|ls-remote|ls-tree|remote|config|describe|shortlog|reflog|blame|show-ref|for-each-ref|cat-file|stash\\s+list))(?=\\s|$)`,
);

const GATED_WRITE = new RegExp(`${PREFIX}(?:${GIT_OPTS}\\s+(?:commit|push|merge)(?=\\s|$)|gh\\s+pr\\s+merge(?=\\s|$))`);

/** The steps of `command` as written, quotes kept: the same cut as shellSteps, for reading a pattern. */
function rawSteps(command: string): string[] {
	const quoted: string[] = [];

	const text = shellRuns(command)
		.map(r => (r.code ? r.text : `\uE000${quoted.push(r.text) - 1}\uE001`))
		.join("");

	return text
		.split(/(&&|\|\||[;|\n])/)
		.filter((_, i) => i % 2 === 0)
		.map(s => s.replace(/\uE000(\d+)\uE001/g, (_, n: string) => quoted[Number(n)]));
}

/** Whether a pipeline's last stage hides the first stage's failure; `raw` is that stage with its quotes. */
function masks(last: string, raw: string): boolean {
	if (FILTER_STAGE.test(last)) return true;

	if (PRINT_STAGE.test(last)) return !/\s(?:-[a-zA-Z]*e[a-zA-Z]*|--exit-status)(?=\s|$)/.test(last) && !/\bexit\b/.test(raw);

	return GREP_STAGE.test(last) && !QUIET_GREP.test(last) && (INVERT_GREP.test(last) || ALTERNATION.test(raw));
}

/**
 * A pipeline whose last stage only filters text (`test | grep -E "fail|pass"`, `build 2>&1 | tail`),
 * joined by && to a commit, push or merge: the pipeline exits with the filter's status, so the write
 * runs even when the first stage failed. Returns the first stage, the filter, and the write. A
 * `set -o pipefail` before the pipeline clears it.
 */
export function maskedGate(command: string): [string, string, string] | undefined {
	const steps = shellSteps(command);
	const raw = rawSteps(command);
	let pipefail = false;

	for (let i = 0; i < steps.length; ) {
		const set = /^set\s+(?:([-+])[a-z]*o\s+pipefail|.*\s([-+])o\s+pipefail)\b/.exec(steps[i].text);

		if (set) pipefail = (set[1] ?? set[2]) === "-";
		let j = i;

		while (steps[j].next === "|" && j + 1 < steps.length) j++;
		const last = steps[j].text;

		if (!pipefail && j > i && steps[j].next === "&&" && !READ_STAGE.test(steps[i].text) && masks(last, raw[j] ?? "")) {
			for (let k = j + 1; k < steps.length; k++) {
				if (GATED_WRITE.test(steps[k].text)) return [steps[i].text, last, steps[k].text];

				// A later pipeline joined by && is still gated by this one.
				if (steps[k].next !== "&&" && steps[k].next !== "|") break;
			}
		}

		i = j + 1;
	}

	return undefined;
}

const MARKER_STEP = new RegExp(`${PREFIX}${GIT_OPTS}\\s+(add|commit|rebase|merge|cherry-pick|am|revert)(?=\\s|$)(.*)$`);
const COMMIT_ALL = /(?:^|\s)-(?:-all|[a-zA-Z]*a[a-zA-Z]*)(?=\s|$)/;

// A quoted pathspec ('' after masking) cannot be read, so it counts as the whole tree.
const ADD_ALL = /^(?:-[a-zA-Z]*[Au][a-zA-Z]*|--all|--update|\.|:\/|:|'')$/;

/** What `git add <args>` stages from the work tree: everything, these paths, or nothing checkable (-p). */
function addScope(args: string[]): "all" | string[] {
	if (args.some(a => /^(?:-[a-zA-Z]*[pi][a-zA-Z]*|--patch|--interactive)$/.test(a))) return [];

	if (args.some(a => ADD_ALL.test(a))) return "all";

	return args.filter(a => !a.startsWith("-"));
}

/**
 * Files whose leftover conflict markers this command would commit: markers already staged, or markers in
 * the work tree that the command stages first (git add in the same repository, or commit -a).
 */
export function markerFiles(command: string, cwd: string): string[] {
	let dir = cwd;
	const staged = new Map<string, "all" | string[]>();

	for (const { text } of shellSteps(command)) {
		// pushd, popd and builtin cd move the directory in ways this walk does not follow.
		if (/^(?:pushd|popd|builtin\s+cd)\b/.test(text)) return [];
		const cd = /^cd(?:\s+(\S+))?$/.exec(text);

		// Quoted text is masked as '' by shellSteps, so a quoted or variable target cannot be resolved.
		if (cd?.[1] && /^-|''|[$`]/.test(cd[1])) return [];

		if (cd) {
			dir = toAbs(cd[1] ?? homedir(), dir);
			continue;
		}

		const m = MARKER_STEP.exec(text);

		if (!m) continue;

		if (/''|[$`]/.test(m[1])) return [];
		const at = [...m[1].matchAll(/-C\s+(\S+)/g)].reduce((d, t) => toAbs(t[1], d), dir);
		const args = m[3].split(/\s+/).filter(Boolean);

		if (m[2] === "add") {
			const before = staged.get(at) ?? [];
			const scope = addScope(args);
			staged.set(at, before === "all" || scope === "all" ? "all" : [...before, ...scope]);
			continue;
		}

		if (m[2] === "commit" ? args.includes("--dry-run") : !args.includes("--continue")) continue;
		const scope = m[2] === "commit" && COMMIT_ALL.test(m[3]) ? "all" : staged.get(at);
		const checks = [["diff", "--cached", "--check"]];

		if (scope === "all") checks.push(["diff", "--check"]);
		else if (scope?.length) checks.push(["diff", "--check", "--", ...scope]);
		const files = new Set<string>();

		for (const check of checks) {
			for (const line of git(check, at, true).out?.split("\n") ?? []) {
				const hit = /^(.+?):\d+: leftover conflict marker$/.exec(line);

				if (hit) files.add(hit[1]);
			}
		}

		if (files.size > 0) return [...files];
	}

	return [];
}

// The pattern after -f and any options or --: a quoted string whole, or a bare word up to shell punctuation.
const PROC_MATCH = /\bp(?:grep|kill)\s+(?:-\w+\s+)*-[a-zA-Z]*f[a-zA-Z]*\s+(?:-\w+\s+)*(?:--\s+)?("[^"]*"|'[^']*'|[^\s;&|)]+)/;

/**
 * The pattern of a `pgrep -f`/`pkill -f` inside a quoted ssh or `bash -c` script: that shell's own command
 * line holds the pattern, so the match finds itself (a waiter loops forever; a kill takes its own ssh).
 * A bracketed pattern ('[b]uild') cannot match its own text and passes, unless the script also holds the
 * unbracketed target (`pkill -f '[b]uild.py'; build.py &`): the pattern is a regex, so test it on the script.
 */
export function selfMatchingPattern(command: string): string | undefined {
	const runs = shellRuns(command);

	for (let i = 1; i < runs.length; i++) {
		const before = runs[i - 1];

		if (runs[i].code || !before.code || !/(?:\bssh\b[^;&|\n]*|\b(?:ba)?sh\s+-c\s*)$/.test(before.text)) continue;
		const pattern = PROC_MATCH.exec(runs[i].text)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");

		if (pattern && (!pattern.includes("[") || regexMatches(pattern, runs[i].text))) return pattern;
	}

	return undefined;
}

function regexMatches(pattern: string, text: string): boolean {
	try {
		return new RegExp(pattern).test(text);
	} catch {
		return false;
	}
}

/** An abbreviated SHA passed as `head_sha=`: the Actions runs API matches only the full 40-char SHA and returns an empty list. */
export function shortHeadSha(command: string): string | undefined {
	return /\bgh\s+api\b[^;&|\n]*[?&]head_sha=([0-9a-f]{4,39})(?![0-9a-f])/i.exec(command)?.[1];
}

/** An abbreviated SHA in a gh api commits/ or statuses/ path segment: the API resolves only the full 40-char SHA and 422s on a prefix. The window stops at the first =, so a SHA in a field value or URL quoted into one is not a path. */
export function shortApiSha(command: string): string | undefined {
	return /\bgh\s+api\b[^;&|\n=]*\/(?:commits|statuses)\/([0-9a-f]{4,39})(?![0-9a-f])/i.exec(command)?.[1];
}

/** An abbreviated SHA in a git://commit/ or git://show/ read path: the internal git tool resolves only the full 40-char SHA. */
export function shortGitRead(path: string): string | undefined {
	return /^git:\/\/(?:commit|show)\/([0-9a-f]{4,39})(?![0-9a-f])/i.exec(path.trim())?.[1];
}

const GH_CALL = /(?:^|[\s;&|(`$])gh\s+(?:api|pr|run|issue|repo|search|release|workflow)\b/;
const POLL_FLOOR_S = 300;

/**
 * The shortest sleep of a while/until loop that calls gh, when it is under 5 minutes: every lane shares
 * one GitHub identity (5,000 REST calls and 5,000 GraphQL points an hour), and 45-120 s CI watchers
 * emptied it for the whole fleet (Nov-Dec 2026). A bounded for loop passes.
 */
export function ghPollSeconds(command: string): number | undefined {
	const runs = shellRuns(command);

	const code = runs
		.filter(r => r.code)
		.map(r => r.text)
		.join(" ");

	// "$(gh ...)" inside double quotes still runs gh.
	const ghRuns = GH_CALL.test(code) || runs.some(r => !r.code && r.text.startsWith('"') && /\$\(\s*gh\s/.test(r.text));

	if (!/\b(?:while|until)\b/.test(code) || !/\bdo\b/.test(code) || !ghRuns) return undefined;
	// shortcut: the shortest sleep anywhere in the command counts, not per loop body; parse loop bodies if a mixed command is refused.
	const secs = [...code.matchAll(/\bsleep\s+(\d*\.?\d+)([smh]?)(?=[\s;&|)]|$)/g)].map(m => Number(m[1]) * ({ m: 60, h: 3600 }[m[2]] ?? 1));
	const least = Math.min(...secs);

	return secs.length > 0 && least < POLL_FLOOR_S ? least : undefined;
}

/** The git stash steps of `command`, in order; quoted text is data, and a quoted cd or -C target ends the walk. */
export function stashSteps(command: string, cwd: string): StashStep[] {
	const steps: StashStep[] = [];
	let dir = cwd;
	let changedBefore = false;

	for (const { text: step } of shellSteps(command)) {
		const cd = /^cd(?:\s+(\S+))?$/.exec(step);
		const m = cd ? null : STASH_STEP.exec(step);
		const targets = cd ? [cd[1] ?? homedir()] : [...(m?.[1] ?? "").matchAll(/-C\s+(\S+)/g)].map(t => t[1]);

		if (targets.includes("''")) return steps;

		if (cd) dir = toAbs(targets[0], dir);
		else if (!m) changedBefore ||= step !== "";

		if (!m) continue;
		const [sub = "push", ...rest] = m[2].split(/\s+/).filter(Boolean);
		const push = sub.startsWith("-") || sub === "push" || sub === "save";
		const pop = (sub === "pop" || sub === "apply") && rest.every(a => a.startsWith("-"));
		steps.push({
			dir: targets.reduce((at, t) => toAbs(t, at), dir),
			act: push ? "push" : pop ? "pop" : "other",
			untracked: push && [sub, ...rest].some(a => STASH_UNTRACKED.test(a)),
			predictable: push && !changedBefore && (sub === "save" || wholeTreePush(sub === "push" ? rest : [sub, ...rest])),
			quiet: push && [sub, ...rest].some(a => a === "-q" || a === "--quiet"),
		});
	}

	return steps;
}

/**
 * Home typos in the unquoted part of a local command. Quoted text may be data (an agent-note about the
 * typo), and a remote command's paths belong to another machine, so neither counts.
 */
export function commandHomeTypos(command: string, home = homedir()): string[] {
	if (REMOTE_COMMAND.test(command)) return [];

	return [...new Set(shellRuns(command).flatMap(r => (r.code ? homeTypos(r.text, home) : [])))];
}

/** Expand ~, $HOME, or ${HOME} at the start of a shell path token. */
function expandShellHome(token: string, home = homedir()): string {
	if (token === "~" || token === "$HOME" || token === "${HOME}") return home;

	if (token.startsWith("~/")) return join(home, token.slice(2));

	if (token.startsWith("$HOME/")) return join(home, token.slice(6));

	if (token.startsWith("${HOME}/")) return join(home, token.slice(8));

	return token;
}

/** Tokenize one shell step, stripping single/double quotes and redirections while keeping token boundaries. */
function tokenizeStep(raw: string): string[] {
	const cleaned = raw.trim().replace(/^[({]\s*|\s*[)}]$/g, "");
	const tokens: string[] = [];
	let cur = "";
	let inToken = false;
	let quote = "";

	for (let i = 0; i < cleaned.length; i++) {
		const c = cleaned[i];

		if (quote !== "") {
			if (c === "\\" && quote === '"' && i + 1 < cleaned.length) {
				cur += cleaned[++i];
			} else if (c === quote) {
				quote = "";
			} else {
				cur += c;
			}

			continue;
		}

		if (c === "#" && !inToken) break;

		if (c === "'" || c === '"') {
			quote = c;
			inToken = true;
		} else if (c === "\\" && i + 1 < cleaned.length) {
			cur += cleaned[++i];
			inToken = true;
		} else if (/\s/.test(c)) {
			if (inToken) {
				tokens.push(cur);
				cur = "";
				inToken = false;
			}
		} else {
			cur += c;
			inToken = true;
		}
	}

	if (inToken) tokens.push(cur);

	// Drop redirection tokens (e.g. 2>/dev/null, >/tmp/out, 2>&1).
	const out: string[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];

		if (/^\d*[<>]+&\d+$/.test(t) || /^\d*[<>]+\S+$/.test(t)) continue;

		if (/^\d*[<>]+$/.test(t)) {
			i++;
			continue;
		}

		out.push(t);
	}

	return out;
}

/** Skip leading VAR=val assignments and simple command wrappers (env, nice, ionice, sudo, command, time). */
function unwrapCommand(tokens: string[]): string[] {
	let i = 0;

	while (i < tokens.length) {
		const t = tokens[i];

		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
			i++;
			continue;
		}

		const base = basename(t);

		if (base === "command" || base === "time" || base === "nohup") {
			i++;

			while (i < tokens.length && tokens[i].startsWith("-")) i++;
			continue;
		}

		if (base === "timeout") {
			i++;

			while (i < tokens.length && tokens[i].startsWith("-")) {
				const opt = tokens[i++];

				if (opt === "-k" || opt === "-s" || opt === "--kill-after" || opt === "--signal") i++;
			}

			// Skip the duration argument (e.g. 60, 30s, 2m).
			if (i < tokens.length) i++;
			continue;
		}

		if (base === "env" || base === "sudo" || base === "nice" || base === "ionice" || base === "stdbuf") {
			i++;

			while (i < tokens.length && tokens[i].startsWith("-")) {
				const opt = tokens[i++];

				if (
					(base === "nice" && opt === "-n") ||
					(base === "ionice" && (opt === "-c" || opt === "-n")) ||
					(base === "sudo" && (opt === "-u" || opt === "-g")) ||
					(base === "env" && (opt === "-u" || opt === "-C")) ||
					(base === "stdbuf" && (opt === "-i" || opt === "-o" || opt === "-e"))
				) {
					i++;
				}
			}

			continue;
		}

		break;
	}

	return tokens.slice(i);
}

const BROAD_SYSTEM_ROOTS = new Set(["/", "/home", "/Users", "/var", "/usr", "/opt", "/srv"]);
const BROAD_HOME_DIRS = ["src", "scratch", "worktrees"];

function isBroadSearchRoot(abs: string, home = homedir()): boolean {
	if (BROAD_SYSTEM_ROOTS.has(abs) || abs === home) return true;

	return BROAD_HOME_DIRS.some(sub => abs === join(home, sub));
}

const FIND_ACTIONS = new Set(["-delete"]);

const GREP_VALUE_OPTS = new Set([
	"-e",
	"-f",
	"-m",
	"-A",
	"-B",
	"-C",
	"-d",
	"-D",
	"--regexp",
	"--file",
	"--max-count",
	"--after-context",
	"--before-context",
	"--context",
	"--devices",
	"--directories",
	"--exclude",
	"--exclude-from",
	"--exclude-dir",
	"--include",
	"--label",
	"--binary-files",
]);

/**
 * A bash `find` over a broad root (/, ~, ~/src, ~/scratch, a git repo root) without `-maxdepth <= 2`,
 * or a recursive `grep -r`/`-R` over a broad root or un-excluded directory: these walk `.git`,
 * `node_modules`, and build trees slowly and drive host I/O when `fd`, `rg`, or `plocate` answer in ms.
 */
export function slowSearchCommand(
	command: string,
	cwd: string,
	home = homedir(),
): { kind: "find" | "grep"; target: string } | undefined {
	let dir = cwd;

	for (const rawStep of rawSteps(command)) {
		const tokens = unwrapCommand(tokenizeStep(rawStep));

		if (tokens.length === 0) continue;
		const cmd = basename(tokens[0]);

		if (cmd === "cd") {
			const dest = tokens[1] ?? home;
			dir = resolve(dir, expandShellHome(dest, home));
			continue;
		}

		if (cmd === "find") {
			let i = 1;

			while (i < tokens.length) {
				const t = tokens[i];

				if (t === "-H" || t === "-L" || t === "-P" || /^-O[0-3]$/.test(t)) {
					i++;
				} else if (t === "-D") {
					i += 2;
				} else {
					break;
				}
			}

			const roots: string[] = [];

			while (i < tokens.length && !/^(?:-|!|\(|,)/.test(tokens[i])) {
				roots.push(tokens[i++]);
			}

			if (roots.length === 0) roots.push(".");

			let bounded = false;
			let hasAction = false;

			for (let j = i; j < tokens.length; j++) {
				if (tokens[j] === "-maxdepth" && j + 1 < tokens.length) {
					const depth = Number(tokens[j + 1]);

					if (Number.isInteger(depth) && depth >= 0 && depth <= 2) bounded = true;
				}

				if (FIND_ACTIONS.has(tokens[j])) hasAction = true;
			}

			if (bounded) continue;

			for (const root of roots) {
				const abs = resolve(dir, expandShellHome(root, home));

				if (isBroadSearchRoot(abs, home)) return { kind: "find", target: root };

				if (!hasAction && existsSync(join(abs, ".git"))) return { kind: "find", target: root };
			}

			continue;
		}

		if (cmd === "grep" || cmd === "egrep" || cmd === "fgrep") {
			let recursive = false;
			let hasExcludeDir = false;
			let hasExplicitPattern = false;
			const positional: string[] = [];
			let afterDoubleDash = false;

			for (let i = 1; i < tokens.length; i++) {
				const t = tokens[i];

				if (afterDoubleDash) {
					positional.push(t);
					continue;
				}

				if (t === "--") {
					afterDoubleDash = true;
					continue;
				}

				if (t === "--recursive" || t === "--dereference-recursive") {
					recursive = true;
					continue;
				}

				if (t.startsWith("--exclude-dir=")) {
					hasExcludeDir = true;
					continue;
				}

				if (t.startsWith("--regexp=") || t.startsWith("--file=")) {
					hasExplicitPattern = true;
					continue;
				}

				if (GREP_VALUE_OPTS.has(t)) {
					if (t === "--exclude-dir") hasExcludeDir = true;

					if (t === "-e" || t === "-f" || t === "--regexp" || t === "--file") hasExplicitPattern = true;
					i++;
					continue;
				}

				if (t.startsWith("--")) continue;

				if (t.startsWith("-") && t.length > 1) {
					const flags = t.slice(1);

					for (let f = 0; f < flags.length; f++) {
						const ch = flags[f];

						if (ch === "r" || ch === "R") recursive = true;

						if (ch === "e" || ch === "f") {
							hasExplicitPattern = true;

							// Short option with attached value (-efoo) consumes rest of token; bare (-e) consumes next token.
							if (f === flags.length - 1) i++;
							break;
						}

						if (ch === "m" || ch === "A" || ch === "B" || ch === "C" || ch === "d" || ch === "D") {
							if (f === flags.length - 1) i++;
							break;
						}
					}

					continue;
				}

				positional.push(t);
			}

			if (!recursive) continue;
			const targets = hasExplicitPattern ? positional : positional.slice(1);
			const searchTargets = targets.length > 0 ? targets : ["."];

			for (const target of searchTargets) {
				const abs = resolve(dir, expandShellHome(target, home));

				if (isBroadSearchRoot(abs, home)) return { kind: "grep", target };

				if (!hasExcludeDir && (!existsSync(abs) || isDir(abs))) return { kind: "grep", target };
			}
		}
	}

	return undefined;
}

/**
 * A bash command that reads the asked-for part of a remote file the ssh:// reader refused as too large.
 * ssh hands its arguments to the remote shell, so a path or host with any shell syntax gets no command.
 */
export function remoteReadCommand(url: string, error: string): string | undefined {
	const file = SSH_CAP.exec(error)?.[1];
	const parts = SSH_URL.exec(url);

	if (!file || !parts || !SHELL_SAFE.test(file) || !SHELL_SAFE.test(parts[1])) return undefined;
	const [, host, sel] = parts;

	if (sel?.startsWith("-")) return `ssh ${host} 'tail -n ${sel.slice(1)} ${file}'`;

	if (sel) return `ssh ${host} 'sed -n ${sel.replace("-", ",")}p ${file}'`;

	return `ssh ${host} 'head -n ${REMOTE_HEAD_LINES} ${file}'`;
}

export default function pathGuard(pi: Api, config?: GuardConfig): PathGuard {
	const z = pi.zod;
	const guard = new PathGuard(config ?? loadConfig(z));
	const notices = new Map<string, string[]>();

	/** Keep a notice for the result of this call; calls that never return must not grow the map forever. */
	const note = (id: string, lines: string[]) => {
		notices.set(id, lines);
		const oldest = notices.keys().next().value;

		if (notices.size > MAX_NOTICES && oldest !== undefined) notices.delete(oldest);
	};

	const PathInput = z.object({ path: z.string() }).passthrough();
	const LspInput = z.object({ action: z.string().optional(), file: z.string().optional(), line: z.number().optional(), symbol: z.string().optional() }).passthrough();

	const EditInput = z.object({ input: z.string() }).passthrough();
	const BashInput = z.object({ cwd: z.string().optional(), command: z.string().optional() });
	const FindInput = z.object({ query: z.string(), grep_keywords: z.array(z.string()).optional(), path: z.string().optional() });

	/** The lexical answer to a find: none for a URL or missing scope, undefined when the search was killed. */
	const findFallback = (find: { query: string; grep_keywords?: string[]; path?: string }, cwd: string): string[] | undefined => {
		const scope = find.path?.trim() ? find.path : cwd;

		if (!isLocalPath(scope) || !existsSync(toAbs(scope, cwd))) return [];
		const root = toAbs(scope, cwd);
		const keywords = findKeywords(find.query, find.grep_keywords ?? []);

		if (keywords.length === 0) return [];
		const isFile = !isDir(root);
		const entries = isFile ? lexicalLines(root, keywords) : lexicalMatches(root, keywords)?.map(m => `${m.path} (${m.hits})`);

		return entries ? [formatFallback(root, keywords, entries, isFile)] : undefined;
	};

	/** The local path a path tool targets, without a read selector. */
	const pathOf = (event: ToolEvent, cwd: string) => {
		const parsed = PathInput.safeParse(event.input);

		if (!parsed.success || !isLocalPath(parsed.data.path)) return undefined;
		const { base, sel } = event.toolName === "read" ? splitSelector(parsed.data.path, cwd) : { base: parsed.data.path, sel: "" };

		return { input: parsed.data, base, sel };
	};

	const onEditCall = (event: ToolEvent, cwd: string) => {
		const parsed = EditInput.safeParse(event.input);

		if (!parsed.success) return undefined;
		const { patch, changes } = guard.resolveEdit(parsed.data.input, cwd);

		if (changes.length === 0) return undefined;
		note(event.toolCallId, changes.map(([from, to]) => `[path-guard] '${from}' does not exist; edited '${to}' (its snapshot tag matches).`));

		return { input: { ...parsed.data, input: patch } };
	};

	/** Absolutize a resolvable relative file, and move a stale line to the unique nearest line holding the symbol. */
	const onLspCall = (event: ToolEvent, cwd: string): CallOutcome | undefined => {
		const parsed = LspInput.safeParse(event.input);

		if (!parsed.success || !parsed.data.file || !isLocalPath(parsed.data.file)) return undefined;
		const { action, file, line, symbol } = parsed.data;
		const abs = toAbs(file, cwd);
		const lines = existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, "utf8").split(/\r?\n/) : undefined;
		const input = { ...parsed.data };

		if (lines && file !== abs) input.file = abs;

		if (
			lines &&
			POSITION_ACTIONS.has(action ?? "") &&
			line !== undefined &&
			symbol !== undefined &&
			!/#\d+$/.test(symbol) &&
			!lines[line - 1]?.includes(symbol)
		) {
			const at = nearestSymbolLine(lines, line, symbol);

			if (at !== undefined) input.line = at;
		}

		return input.file !== file || input.line !== line ? { input } : undefined;
	};

	/** When this session's GraphQL refusal is recent, the gh pr call it would retry. */
	let graphqlSpentAt = Number.NEGATIVE_INFINITY;
	/** When this session's REST refusal is recent, the gh REST call it would retry. */
	let restSpentAt = Number.NEGATIVE_INFINITY;
	/** When this session's last find timed out before its judge verified a hit. */
	let findTimedOutAt = Number.NEGATIVE_INFINITY;
	/** Finds already refused once; the same find asked again runs, so the agent can still reach the judge. */
	const refusedFinds = new Set<string>();
	/** Repositories where this session's last git stash saved nothing. */
	const noopStashRepos = new Set<string>();

	/** Bare pops already refused once; the same command asked again runs. */
	const refusedPops = new Set<string>();
	/** Commands refused once for a git write after an unguarded cd; the same command asked again runs. */
	const refusedChains = new Set<string>();
	/** Full SHAs that appeared in any tool output this session: a SHA copied from output is one of these. */
	const seenShas = new Set<string>();
	/** Unseen SHAs already refused once; a command that repeats one runs. */
	const refusedShas = new Set<string>();
	/** git:// read paths refused once for an abbreviated SHA; the same path asked again runs. */
	const refusedGitReads = new Set<string>();

	/**
	 * Why a bare pop in `command` would apply a stash this work did not save: the stash before it saves
	 * nothing (a push earlier in the same command on a clean tree, or this session's last push in that
	 * repository), or, with no push of its own, the top stash was saved on another branch. The stash stack
	 * is shared by every worktree of a repository, so the top entry may be another lane's.
	 */
	const foreignStash = (command: string, cwd: string): string | undefined => {
		if (refusedPops.has(command)) return undefined;
		/** Repository → whether this command's own push saves nothing. */
		const pushed = new Map<string, boolean>();

		for (const step of stashSteps(command, cwd)) {
			const top = step.act === "other" ? undefined : git(["rev-parse", "--show-toplevel"], step.dir).out?.trim();

			if (!top) continue;

			if (step.act === "push") {
				const changes = git(["status", "--porcelain", `--untracked-files=${step.untracked ? "all" : "no"}`], top).out;
				pushed.set(top, step.predictable && changes === "");
				continue;
			}

			const ownPush = pushed.has(top);
			const savesNothing = pushed.get(top) ?? noopStashRepos.has(top);
			pushed.set(top, false);
			const old = git(["stash", "list", "-1", "--format=%gd (%cr): %s"], top).out?.trim();

			if (!old) continue;

			if (savesNothing) {
				noopStashRepos.delete(top);
				refusedPops.add(command);

				return `the git stash before this pop saves nothing (clean tree, or "No local changes to save" earlier in this session), so the bare pop would apply an older stash: ${old}.`;
			}

			if (ownPush) continue;
			// The subject is "WIP on <branch>: ..." or "On <branch>: ..."; a detached HEAD reads "(no branch)".
			const subject = git(["stash", "list", "-1", "--format=%s"], top).out?.trim() ?? "";
			const saved = /^(?:WIP on|On) (.+?): /.exec(subject)?.[1];
			const branch = git(["symbolic-ref", "--short", "-q", "HEAD"], top).out?.trim() || "(no branch)";

			if (!saved || saved === branch) continue;
			refusedPops.add(command);

			return `the top stash was saved on branch '${saved}', but this worktree is on '${branch}'. Every worktree of a repository shares one stash stack, so it may be another lane's: ${old}.`;
		}

		return undefined;
	};

	/** Refuse a git://commit or git://show read that carries an abbreviated SHA, once per path. */
	const onGitReadCall = (event: ToolEvent): CallOutcome | undefined => {
		const parsed = PathInput.safeParse(event.input);

		if (!parsed.success) return undefined;
		const sha = shortGitRead(parsed.data.path);

		if (!sha || refusedGitReads.has(parsed.data.path)) return undefined;
		refusedGitReads.add(parsed.data.path);

		return {
			block: true,
			reason: `[path-guard] '${sha}' is abbreviated: the git:// tool resolves only the full 40-char SHA. Resolve it first (git rev-parse ${sha}, or the API's .head.sha), or repeat this read if you mean it.`,
		};
	};

	/** Answer a find with the literal search at once while this session's judge is missing the budget. */
	const onFindCall = (event: ToolEvent, cwd: string): CallOutcome | undefined => {
		const age = Date.now() - findTimedOutAt;
		const parsed = FindInput.safeParse(event.input);

		if (age >= FIND_HOLD_MS || !parsed.success) return undefined;
		const key = JSON.stringify([parsed.data.query, toAbs(parsed.data.path?.trim() || ".", cwd)]);

		if (refusedFinds.has(key)) return undefined;
		const answer = findFallback(parsed.data, cwd);

		if (answer?.length === 0) return undefined;
		refusedFinds.add(key);
		const why = `[path-guard] find timed out in this session ${Math.max(1, Math.round(age / 60_000))} min ago or less: its judge did not answer within the 20 s budget, so this call would likely wait 20 s and time out the same way. Repeat this exact find to run it anyway.`;

		return {
			block: true,
			reason: answer
				? [`${why} The literal search ran instead:`, ...answer].join("\n")
				: `${why} The literal search of that scope did not finish in 8 s either; narrow path, or grep a known directory.`,
		};
	};

	/**
	 * Refuse a bash command that carries a hand-completed full SHA, and name the real one; refuse a
	 * GraphQL-backed gh pr command soon after GitHub refused GraphQL, and give its REST form.
	 */
	const onBashCall = (event: ToolEvent, cwd: string): CallOutcome | undefined => {
		const parsed = BashInput.safeParse(event.input);

		if (!parsed.success || !parsed.data.command) return undefined;
		const command = parsed.data.command;
		// Quoted text (an echo, a note) names gh pr or git stash without running it.
		const runs = shellRuns(command).flatMap(r => (r.code ? [r.text] : []));
		const held = Date.now() - graphqlSpentAt < GRAPHQL_HOLD_MS && GH_PR.test(runs.join(" "));
		const rest = held ? restFallback(command) : undefined;

		if (rest) {
			return {
				block: true,
				reason: `[path-guard] GitHub refused GraphQL in this session ${Math.round((Date.now() - graphqlSpentAt) / 60_000)} min ago, and gh pr uses GraphQL, so this call would fail the same way. REST has its own budget: ${rest}. Check the GraphQL budget with: gh api rate_limit --jq .resources.graphql`,
			};
		}

		// REST has its own shared budget; one refusal means every gh REST retry fails the same way.
		if (!refusedChains.has(command) && Date.now() - restSpentAt < REST_HOLD_MS && ghRestRuns(command).length > 0) {
			refusedChains.add(command);

			return {
				block: true,
				reason: `[path-guard] GitHub refused a REST call in this session ${Math.round((Date.now() - restSpentAt) / 60_000)} min ago, so this gh REST call would fail the same way. gh api rate_limit can still show budget while REST refuses; read the real reset with: gh api -i <same endpoint> 2>&1 | grep -i x-ratelimit. Use output you already captured instead of retrying, or repeat this command if you mean it.`,
			};
		}

		const bashCwd = parsed.data.cwd ? toAbs(parsed.data.cwd, cwd) : cwd;
		const chain = refusedChains.has(command) ? undefined : unguardedCd(command, bashCwd);

		if (chain) {
			refusedChains.add(command);

			return {
				block: true,
				reason: `[path-guard] '${chain[0]}' does not exist yet, and the cd into it is not joined to '${chain[1]}' with &&. If that cd fails, the git command runs in '${chain[2]}' instead. Join the steps with && (or start with set -e), or repeat this command if you mean it.`,
			};
		}

		const masked = refusedChains.has(command) ? undefined : maskedGate(command);

		if (masked) {
			refusedChains.add(command);

			return {
				block: true,
				reason: `[path-guard] '${masked[2]}' runs only if the pipeline before it exits 0, but that pipeline exits with '${masked[1]}', which succeeds even when '${masked[0]}' fails. Start with set -o pipefail, check the first command's status before the write, or repeat this command if you mean it.`,
			};
		}

		const markers = refusedChains.has(command) ? [] : markerFiles(command, bashCwd);

		if (markers.length > 0) {
			refusedChains.add(command);

			return {
				block: true,
				reason: `[path-guard] this command would commit leftover conflict markers (<<<<<<<, =======, >>>>>>>) in: ${markers.slice(0, MAX_SUGGESTIONS).join(", ")}. Resolve them first (git diff --check lists each line), or repeat this command if you mean it.`,
			};
		}

		const poll = refusedChains.has(command) ? undefined : ghPollSeconds(command);

		if (poll !== undefined) {
			refusedChains.add(command);

			return {
				block: true,
				reason: `[path-guard] this loop calls gh every ${poll} s. Every lane shares one GitHub identity (5,000 REST calls and 5,000 GraphQL points an hour), and loops like this emptied it for the whole fleet. Sleep ${POLL_FLOOR_S} s or more between calls, or repeat this command if it stops after a few rounds.`,
			};
		}

		const selfMatch = refusedChains.has(command) ? undefined : selfMatchingPattern(command);

		if (selfMatch) {
			refusedChains.add(command);

			return {
				block: true,
				reason: selfMatch.includes("[")
					? `[path-guard] pgrep/pkill -f '${selfMatch}' runs inside a quoted ssh or bash -c script that also contains the unbracketed target, so the pattern still matches that shell's own command line: a kill takes its own shell. Run the kill and the launch in separate ssh calls, or repeat this command if you mean it.`
					: `[path-guard] pgrep/pkill -f '${selfMatch}' runs inside a quoted ssh or bash -c script, and that shell's own command line contains '${selfMatch}', so it matches itself: a wait loop never ends and a kill takes its own shell. Bracket one character ('[${selfMatch[0]}]${selfMatch.slice(1)}') so the pattern cannot match its own text, or repeat this command if you mean it.`,
			};
		}

		const slowSearch = refusedChains.has(command) ? undefined : slowSearchCommand(command, bashCwd);

		if (slowSearch) {
			refusedChains.add(command);

			return {
				block: true,
				reason:
					slowSearch.kind === "find"
						? `[path-guard] broad 'find ${slowSearch.target}' walks unignored trees (.git, node_modules, target) slowly and drives host I/O. Use 'fd' (git-aware, fast), 'plocate <name>' (instant indexed lookup), or the built-in glob/fffind tools instead, add '-maxdepth 2' / narrow the path, or repeat this exact command if you need find.`
						: `[path-guard] recursive grep over '${slowSearch.target}' scans unignored trees (.git, node_modules, build artifacts) slowly. Use 'rg' (ripgrep, git-aware and much faster) or the built-in grep/ffgrep tools instead, narrow the path with '--exclude-dir', or repeat this exact command if you need grep.`,
			};
		}

		const shortSha = refusedChains.has(command) ? undefined : shortHeadSha(command);

		if (shortSha) {
			refusedChains.add(command);

			return {
				block: true,
				reason: `[path-guard] head_sha=${shortSha} is abbreviated. The Actions runs API matches only the full 40-char SHA, so it returns an empty workflow_runs list and a watcher never fires. Use the full SHA (gh pr view <n> --json headRefOid -q .headRefOid, or git rev-parse ${shortSha}), or repeat this command if you mean it.`,
			};
		}

		const herdr = refusedChains.has(command) ? undefined : herdrHold(command);

		if (herdr) {
			refusedChains.add(command);

			return { block: true, reason: `[path-guard] ${herdr}` };
		}

		const apiSha = refusedChains.has(command) ? undefined : shortApiSha(command);

		if (apiSha) {
			refusedChains.add(command);

			return {
				block: true,
				reason: `[path-guard] '${apiSha}' in a commits/ or statuses/ path is abbreviated. The API resolves only the full 40-char SHA and answers 422 No commit found for a prefix. Resolve it first (git rev-parse ${apiSha}, or gh api repos/{owner}/{repo}/pulls/<n> --jq .head.sha), or repeat this command if you mean it.`,
			};
		}

		const stashWhy = foreignStash(command, bashCwd);

		if (stashWhy) {
			return {
				block: true,
				reason: `[path-guard] ${stashWhy} Name the stash (git stash list; git stash pop stash@{N}) or repeat this command if you mean it.`,
			};
		}

		const shas = inventedShas(command, bashCwd);

		if (shas.length === 0) {
			const unseen = unseenShas(remoteWrites(command), bashCwd, s => seenShas.has(s) || refusedShas.has(s));

			if (unseen.length === 0) return undefined;

			for (const sha of unseen) refusedShas.add(sha);

			return {
				block: true,
				reason: `[path-guard] ${unseen.map(s => `'${s}'`).join(", ")} appeared in no tool output in this session and is not a commit in this clone, so it may be completed by hand. Copy a full SHA from output (gh api repos/{owner}/{repo}/pulls/<n> --jq .head.sha, git rev-parse), or repeat this command if you copied it from elsewhere.`,
			};
		}

		return {
			block: true,
			reason: shas
				.map(
					([bad, real]) =>
						`[path-guard] '${bad}' is not a commit in this repository, but its first characters name '${real}'. A full SHA must be copied from git rev-parse or the API (.head.sha), never completed by hand. Retry with the real SHA if that is the commit you mean.`,
				)
				.join("\n"),
		};
	};

	pi.on("tool_call", (event, ctx) => {
		try {
			gitDeadline = Date.now() + HANDLER_BUDGET_MS;

			if (event.toolName === "bash") return onBashCall(event, ctx.cwd);

			if (event.toolName === "edit") return onEditCall(event, ctx.cwd);

			if (event.toolName === "lsp") return onLspCall(event, ctx.cwd);

			if (event.toolName === "find") {
				const held = onFindCall(event, ctx.cwd);

				if (held) return held;
			}

			if (event.toolName === "read") {
				const held = onGitReadCall(event);

				if (held) return held;
			}

			if (!PATH_TOOLS.has(event.toolName)) return undefined;
			const target = pathOf(event, ctx.cwd);

			if (!target || (event.toolName !== "read" && GLOB_CHARS.test(target.base))) return undefined;
			const hit = guard.resolve(target.base, ctx.cwd);

			if (!hit) return undefined;
			note(event.toolCallId, [`[path-guard] '${target.base}' does not exist; used '${hit.path}' (${hit.why}).`]);

			return { input: { ...target.input, path: hit.path + target.sel } };
		} catch {
			return undefined;
		}
	});

	/** Suggestion blocks for the missing paths behind a failed call. */
	const suggestionsFor = (event: ToolResultEvent, cwd: string, text: string): string[] => {
		// A find that answered proves the judge is back.
		if (event.toolName === "find" && !event.isError) findTimedOutAt = Number.NEGATIVE_INFINITY;

		if (event.toolName === "find" && event.isError && FIND_TIMED_OUT.test(text.slice(0, 500))) {
			findTimedOutAt = Date.now();
			const parsed = FindInput.safeParse(event.input);

			return parsed.success ? (findFallback(parsed.data, cwd) ?? []) : [];
		}

		if (event.toolName === "bash") {
			const parsed = BashInput.safeParse(event.input);
			const typos = parsed.success && GH_NOT_FOUND.test(text) ? ownerTypoHints(parsed.data.command ?? "") : [];

			if (parsed.success) typos.push(...herdrHints(parsed.data.command ?? "", text));

			// A command that succeeded may print git's error text as data (git show HEAD:errors.txt).
			if (parsed.success && event.isError) typos.push(...missingCommitHints(parsed.data.command ?? "", text, parsed.data.cwd ? toAbs(parsed.data.cwd, cwd) : cwd));

			const steps = parsed.success ? stashSteps(parsed.data.command ?? "", parsed.data.cwd ? toAbs(parsed.data.cwd, cwd) : cwd) : [];
			const outcomes = text.match(/No local changes to save|Saved working directory/g) ?? [];
			// Each push that is not quiet prints one of these, in order; another count means a push failed, so none is matched.
			const matched = outcomes.length === steps.filter(s => s.act === "push" && !s.quiet).length;

			for (const step of steps) {
				const top = step.act === "other" ? undefined : git(["rev-parse", "--show-toplevel"], step.dir).out?.trim();
				const outcome = step.act === "push" && !step.quiet && matched ? outcomes.shift() : undefined;

				if (!top) continue;

				if (outcome === "No local changes to save") noopStashRepos.add(top);
				else noopStashRepos.delete(top);
			}

			if (GRAPHQL_LIMIT.test(text)) {
				graphqlSpentAt = Date.now();
				const rest = parsed.success ? restFallback(parsed.data.command ?? "") : undefined;

				typos.push(
					`[path-guard] GitHub's GraphQL budget is spent; it refills hourly, and gh pr commands use it, so a retry fails the same way. REST has its own budget${rest ? `: ${rest}` : " (gh api repos/{owner}/{repo}/...)"}.`,
				);
			} else if (
				event.isError &&
				parsed.success &&
				!/GraphQL:|\/graphql\b/i.test(text) &&
				ghRestRuns(parsed.data.command ?? "").length > 0 &&
				REST_LIMIT.test(text)
			) {
				restSpentAt = Date.now();
			}

			if (!event.isError) return typos;
			const bashCwd = parsed.success && parsed.data.cwd ? toAbs(parsed.data.cwd, cwd) : cwd;
			const homes = parsed.success ? [...commandHomeTypos(parsed.data.command ?? ""), ...homeTypos(parsed.data.cwd ?? "")] : [];

			const homeHints = [...new Set(homes)].map(
				t => `[path-guard] '${t}' does not exist; the home directory is '${homedir()}'. Retry with that path.`,
			);

			const missing = new Set<string>();

			for (const re of BASH_MISSING) for (const m of text.matchAll(re)) missing.add(m[1]);

			// A bare word (`python3`) is a missing program, not a script path.
			const scripts = [...missing]
				.filter(p => p.includes("/") || p.includes("."))
				.slice(0, 2)
				.flatMap(p => (existsSync(toAbs(p, bashCwd)) ? [] : [formatSuggestions(p, guard.suggest(p, bashCwd))]));

			return [...typos, ...homeHints, ...scripts];
		}

		if (event.toolName === "read" && event.isError) {
			const url = PathInput.safeParse(event.input);
			const command = url.success ? remoteReadCommand(url.data.path, text.trim()) : undefined;

			if (command) return [`[path-guard] The ssh:// reader stops at 1 MiB. Read the part you need with bash: ${command}`];
		}

		if (!event.isError || !NOT_FOUND.test(text.slice(0, 500))) return [];
		const edit = EditInput.safeParse(event.input);

		const paths =
			event.toolName === "edit"
				? edit.success
					? [...edit.data.input.matchAll(EDIT_HEADER)].map(m => m[1])
					: []
				: [pathOf(event, cwd)?.base ?? ""];

		const globTool = event.toolName !== "read" && event.toolName !== "edit";

		return paths
			.slice(0, 2)
			.filter(p => p !== "" && !SCHEME.test(p) && !(globTool && GLOB_CHARS.test(p)) && !existsSync(toAbs(p, cwd)))
			.map(p => formatSuggestions(p, guard.suggest(p, cwd)));
	};

	pi.on("tool_result", (event, ctx) => {
		try {
			gitDeadline = Date.now() + HANDLER_BUDGET_MS;
			const notice = notices.get(event.toolCallId);
			notices.delete(event.toolCallId);
			const tracked = event.toolName === "bash" || event.toolName === "edit" || PATH_TOOLS.has(event.toolName);

			const text = event.content.map(b => b.text ?? "").join("\n");

			if (seenShas.size > 10_000) seenShas.clear();

			for (const sha of text.match(FULL_SHA) ?? []) seenShas.add(sha);

			if (!tracked) return undefined;

			if (!event.isError && event.toolName !== "bash") {
				if (event.toolName !== "glob" && event.toolName !== "find") {
					guard.rememberSnapshots(text, ctx.cwd, event.toolName !== "grep");
				}

				const target = event.toolName === "read" ? pathOf(event, ctx.cwd) : undefined;

				if (target && existsSync(toAbs(target.base, ctx.cwd))) guard.remember(toAbs(target.base, ctx.cwd));
			}

			const extra = suggestionsFor(event, ctx.cwd, text);

			if (!notice && extra.length === 0) return undefined;
			const content = [...event.content];

			if (notice) content.unshift({ type: "text", text: notice.join("\n") });

			for (const t of extra) content.push({ type: "text", text: t });

			return { content };
		} catch {
			return undefined;
		}
	});

	return guard;
}
