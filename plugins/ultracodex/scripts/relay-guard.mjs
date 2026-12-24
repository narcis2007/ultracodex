#!/usr/bin/env node
// PreToolUse guard (Bash) for the ultracodex agents. What an agent may run follows from the
// agent type the Workflow helper chose — never from what the model asks for:
//
//   job relay (ultracodex:codex-relay) — copies untrusted text, so it may run exactly
//     node "<plugin>/scripts/codex-node.mjs" part (new|ucx-<12 hex>) K N HASH <<'UCX_P…'
//     <encoded lines: no quote, no control characters>
//     UCX_P…
//     node "<plugin>/scripts/codex-node.mjs" wait <runId> [--max-wait <1..600>]
//     node "<plugin>/scripts/codex-node.mjs" page <runId> <k>
//
//   key agent (ultracodex:codex-key) — its prompt holds no task text; it may run exactly
//     node "<plugin>/scripts/codex-node.mjs" key
//     node "<plugin>/scripts/codex-node.mjs" expect <64 hex>
//
//   reader (ultracodex:codex-reader) — the Claude stages of the shipped workflows that read
//     reviewed code; its Bash runs only read-only git commands, so it can neither compute a
//     signature nor announce a request, whatever the code it reads tells it.
//
// These commands are allowed without a permission prompt; anything else those agents try is
// denied. Every other subagent is refused the runner's privileged commands (key, expect) and
// otherwise gets no opinion from this hook; the main conversation is never judged here.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const RELAY_TYPES = new Set(["ultracodex:codex-relay", "codex-relay"]);
const KEY_TYPES = new Set(["ultracodex:codex-key", "codex-key"]);
const READER_TYPES = new Set(["ultracodex:codex-reader", "codex-reader"]);
const RUN_ID = String.raw`\d{8}T\d{6}Z-[0-9a-f]{6}`;
const UPLOAD = String.raw`(?:new|ucx-[0-9a-f]{12})`;
const MAX_RELAY_WAIT_SEC = 600;

function normalizePath(value) {
  return String(value).replace(/\\/g, "/").replace(/\/+$/, "");
}

export function runnerPath(pluginRoot) {
  return `${normalizePath(pluginRoot)}/scripts/codex-node.mjs`;
}

// { command: "part" | "wait" | "page" | "key" | "expect", problem: null } for an allowed
// shape of the runner's own commands, else { command: null, problem }.
export function classifyRelayCommand(command, pluginRoot) {
  const deny = (problem) => ({ command: null, problem });
  if (typeof command !== "string" || !command.trim()) return deny("empty command");
  const text = command.replace(/\r\n?/g, "\n").trim();
  const runner = runnerPath(pluginRoot);
  const [first, ...rest] = text.split("\n");
  const prefix = /^node\s+"([^"]+)"\s+(.*)$/.exec(first);
  if (!prefix) return deny('the relay may only run: node "<runner>" part … | wait … | page …');
  const samePath = process.platform === "win32" ? normalizePath(prefix[1]).toLowerCase() === runner.toLowerCase() : normalizePath(prefix[1]) === runner;
  if (!samePath) return deny(`the relay may only run the plugin's own runner (${runner})`);
  const args = prefix[2].trim();
  if (args === "key") return rest.length ? deny("key takes no input") : { command: "key", problem: null };
  if (/^expect [0-9a-f]{64}$/.test(args)) return rest.length ? deny("expect takes no input") : { command: "expect", problem: null };
  const wait = new RegExp(`^wait ${RUN_ID}(?: --max-wait (\\d{1,3}))?$`).exec(args);
  // a long poll: the relay runs `wait <runId> --max-wait 570` under a 600 s Bash timeout
  if (wait && Number(wait[1] ?? 0) <= MAX_RELAY_WAIT_SEC) return rest.length ? deny("wait takes no input") : { command: "wait", problem: null };
  if (new RegExp(`^page ${RUN_ID} \\d{1,3}$`).test(args)) return rest.length ? deny("page takes no input") : { command: "page", problem: null };
  const part = new RegExp(`^part ${UPLOAD} \\d{1,3} \\d{1,3} [0-9a-f]{8} <<'(UCX_PX*)'$`).exec(args);
  if (!part) return deny("not an allowed part/wait/page command");
  const delimiter = part[1];
  const end = rest.indexOf(delimiter);
  if (end < 1) return deny("the heredoc body is missing or not terminated by its delimiter");
  if (rest.slice(end + 1).some((line) => line.trim() !== "")) return deny("nothing may follow the heredoc");
  const body = rest.slice(0, end);
  for (const line of body) {
    for (const char of line) {
      const code = char.codePointAt(0);
      if (code === 0x27 || code === 0x5c || code < 0x20 || code === 0x7f) return deny("the part contains characters an encoded part never has");
    }
  }
  return { command: "part", problem: null };
}

// Read-only git for the reader: one command, no shell syntax, no option that runs a program,
// writes a file or reads files outside the repository's objects. The reader's commands run
// as the owner, unsandboxed, so each rule below closes a measured way (git 2.55) to run a
// program through a "read-only" git command.
const GIT_READ = new Set([
  "diff", "log", "show", "status", "blame", "ls-files", "ls-tree", "grep", "rev-parse",
  "merge-base", "cat-file", "describe", "shortlog", "diff-tree", "rev-list", "name-rev",
]);
// Long options (without the dashes) a reader may not use, abbreviated or not: git accepts
// unique prefixes (`git grep --open-files=<cmd>` runs <cmd>).
const GIT_BANNED = ["output", "ext-diff", "no-index", "contents", "open-files-in-pager", "exec", "upload-pack", "config"];
const READER_GIT = "git -c safe.bareRepository=explicit";

// The words bash would pass to git, or null when the command uses syntax that could make
// them differ from what is checked here: unquoted globs and braces (a file named
// `--output=x` in the reviewed tree would turn `--outp*` into an option), subshells,
// history or comments, or an unterminated quote. `$`, backticks and backslashes are refused
// before this, so quoted text is literal.
export function shellWords(text) {
  const words = [];
  let word = null;
  let quote = null;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === " " || char === "\t") {
      // bash separates words on blanks only (a no-break space is part of a word)
      if (word !== null) words.push(word);
      word = null;
    } else if (/[*?[\]{}()!#]/.test(char)) {
      return null;
    } else {
      word = (word ?? "") + char;
    }
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words;
}

export function checkReaderCommand(command, { env = process.env, cwd = process.cwd() } = {}) {
  const text = typeof command === "string" ? command.trim() : "";
  if (!text) return "empty command";
  if (/[\n\r;&|<>`$\\~]/.test(text)) return "one git command, without pipes, redirections, substitutions, backslashes or ~";
  const words = shellWords(text);
  if (!words) return "quote patterns and paths: no unquoted * ? [ ] { } ( ) ! #, and no unterminated quote";
  if (words[0] !== "git") return `a reader may only run read-only git commands (${READER_GIT} [-C <repository>] <subcommand> …)`;
  // git itself then refuses any bare repository it would only have found by looking around
  // (measured on git 2.55: an embedded one, one behind a junction, one with a commondir file) —
  // command-line configuration is protected, so no repository can switch it off.
  if (words[1] !== "-c" || words[2] !== "safe.bareRepository=explicit") return `every git command of a reader starts with: ${READER_GIT}`;
  const at = words[3] === "-C" ? 5 : 3;
  const sub = words[at];
  if (!GIT_READ.has(sub)) return `git ${sub ?? "(nothing)"} is not one of the read-only commands a reader may run`;
  const home = normalizePath(env.ULTRACODEX_HOME ? path.resolve(env.ULTRACODEX_HOME) : path.join(os.homedir(), ".ultracodex")).toLowerCase();
  for (const word of [...words.slice(3, at), ...words.slice(at + 1)]) {
    const lower = normalizePath(word).toLowerCase();
    if (lower.includes(".ultracodex") || lower.includes(home)) return "the runner's home is off limits";
    // Windows authenticates to the host of a network path (//host/share), handing it the
    // owner's NTLM hash — checked before this guard touches any path itself
    if (/(^|[^:])\/\//.test(word)) return "network paths (//host/…) are not allowed for a reader";
    if (word.startsWith("--") && word !== "--") {
      const name = word.slice(2).split("=")[0].toLowerCase();
      const banned = GIT_BANNED.find((option) => option.startsWith(name) || name.startsWith(option));
      if (banned) return `--${banned} (or an abbreviation of it) is not allowed for a reader`;
    } else if (/^-[^-]/.test(word) && word.includes("O")) {
      // short options bundle: `git grep -nO<cmd>` is `-n -O<cmd>`, which runs <cmd> (measured)
      return "-O (open in a pager), alone or bundled, is not allowed for a reader";
    }
  }
  // Which repository git will use — a second line of defence behind safe.bareRepository. A
  // directory inside the reviewed tree can hold a repository of its own (ordinary files to
  // commit), whose config git would load. A tree checked out by git never contains a `.git`
  // of its own, so a `.git` marks a real repository.
  let start = cwd;
  if (at === 5) {
    const value = words[4];
    // No `..`: path.resolve drops `hop/..` as text, but the kernel follows `hop` first — a
    // committed symlink would put git somewhere this check never looked.
    if (value.split("/").includes("..")) return "-C may not contain .. (name the directory itself)";
    // Git Bash rewrites a POSIX-looking argument before git.exe sees it (/c/x becomes C:/x),
    // while Node would read it as \c\x on the current drive: only a native path is judged
    // the way git will see it.
    if (process.platform === "win32" && value.startsWith("/")) return "-C needs a Windows path (C:/…) here, not a POSIX-style one";
    start = path.resolve(cwd, value);
  }
  return gitStartProblem(start);
}

// Where git looks for its repository when started in `start`: at each level `<dir>/.git`
// first, then `<dir>` itself. A directory with a HEAD entry counts as a repository of its own
// — git needs nothing else there when a `commondir` file sends it elsewhere for objects, refs
// and config — so one found before any `.git` refuses the command, and so does a start that
// cannot be resolved (never allowed on a guess). git walks up the physical path (links
// resolved; measured on Windows through a junction), so both it and the path as written are
// walked.
function gitStartProblem(start) {
  const logical = path.resolve(start);
  let physical;
  try {
    physical = fs.realpathSync.native(logical);
  } catch {
    return "that directory cannot be resolved here, so where git would start is unknown";
  }
  if (walkFindsHead(logical) || (physical !== logical && walkFindsHead(physical))) {
    return "git would start inside something it takes for a repository of its own (a HEAD before any .git); use git -C <repository root>";
  }
  return null;
}

function walkFindsHead(start) {
  let dir = start;
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return false;
    if (fs.existsSync(path.join(dir, "HEAD"))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// Returns null when `agentType` may run `command`, or the reason it may not. For an agent
// type this plugin does not confine, null means "no opinion". `context.cwd` is the agent's
// working directory (the hook input's cwd), against which a reader's `git -C` is resolved.
export function checkAgentCommand(agentType, command, pluginRoot, context = {}) {
  if (READER_TYPES.has(agentType)) return checkReaderCommand(command, context);
  const { command: kind, problem } = classifyRelayCommand(command, pluginRoot);
  if (KEY_TYPES.has(agentType)) return problem ?? (kind === "key" || kind === "expect" ? null : "the key agent may only run key and expect");
  if (RELAY_TYPES.has(agentType)) return problem ?? (kind === "key" || kind === "expect" ? "a job relay may never read the key or announce a request" : null);
  // any other subagent: only the runner's privileged commands are refused
  return invokesPrivileged(command) ? "only the ultracodex key agent may run the runner's key or expect command" : null;
}

function invokesPrivileged(command) {
  return typeof command === "string" && /codex-node\.mjs["']?\s+(key|expect)\b/.test(command);
}

// Compatibility: the job relay's view.
export function checkRelayCommand(command, pluginRoot) {
  return checkAgentCommand("ultracodex:codex-relay", command, pluginRoot);
}

function respond(decision, reason) {
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason } }) + "\n"
  );
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return; // not ours to judge
  }
  const agentType = String(input?.agent_type ?? "");
  if (!agentType) return; // the main conversation
  const confined = RELAY_TYPES.has(agentType) || KEY_TYPES.has(agentType) || READER_TYPES.has(agentType);
  if (input.tool_name !== "Bash") {
    // the hook is registered for Bash; other tools of the confined agents are not ours to allow
    if (RELAY_TYPES.has(agentType) || KEY_TYPES.has(agentType)) respond("deny", "the ultracodex relay agents may only use Bash to run the runner");
    return;
  }
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const problem = checkAgentCommand(agentType, input.tool_input?.command, pluginRoot, { cwd });
  if (problem) respond("deny", `ultracodex guard: ${problem}. Use exactly the commands from your instructions.`);
  else if (confined) respond("allow", "ultracodex: a command this agent's type may run");
}

// True when node started this file. Compares real paths: through a symlink or a Windows junction, argv[1] keeps the
// link's path while import.meta.url is the real one, and the script then did nothing and exited 0.
function isMainModule() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isMainModule()) await main();
