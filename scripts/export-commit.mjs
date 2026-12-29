// Local Git objects only. The export conveys no authority.
import { execFileSync } from "node:child_process";
import { closeSync, constants, fsyncSync, openSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";

const head = process.argv[2];
const summary = process.argv.length === 4 && process.argv[3] === "--summary";
const workspace = process.argv[4];
if (!/^[a-f0-9]{40}$/.test(head) || (!summary && process.argv.length !== 3 &&
    (process.argv.length !== 5 || process.argv[3] !== "--workspace" ||
     !path.isAbsolute(workspace) || realpathSync(workspace) !== workspace))) {
  throw Error("Expected a full commit ID and optional --summary or --workspace ABSOLUTE_ROOT");
}
const decode = bytes => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const git = (...args) => decode(execFileSync("git", ["--no-replace-objects", ...args], {
  env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  maxBuffer: 8 << 20, stdio: ["ignore", "pipe", "ignore"],
}));
const commit = git("cat-file", "commit", head);
const parent = /^tree [0-9a-f]{40}\nparent ([0-9a-f]{40})\nauthor /.exec(commit)?.[1];
if (!parent) throw Error("Expected one parent");
function entries(id) {
  return git("ls-tree", "-rz", "--full-tree", id).split("\0").slice(0, -1).map(line => {
    const [, mode, sha, path] = /^(\d+) (?:blob|commit) ([0-9a-f]{40})\t([^\r\n\t]+)$/.exec(line) || [];
    if (!path) throw Error("Unsupported Git path");
    return { path, mode, sha };
  });
}
const base = entries(parent);
const previous = new Map(base.map(row => [row.path, row]));
let remaining = 4 << 20;
const files = [];
for (const {path, mode, sha} of entries(head)) {
  const prior = previous.get(path);
  previous.delete(path);
  if (prior?.sha === sha && prior.mode === mode) continue;
  if (files.length >= 64 || !/^100(644|755)$/.test(mode)) throw Error("Unsupported change set");
  const content = git("cat-file", "blob", sha);
  if ((remaining -= Buffer.byteLength(content)) < 0) throw Error("Content limit");
  files.push({path, mode, content});
}
if (!files.length || previous.size) throw Error("Empty change or deletion");
const data = Buffer.from(JSON.stringify({version: 1, commit, prior: git("cat-file", "commit", parent), base, files}));
if (data.length > 8 << 20) throw Error("Export limit");
const sha256 = createHash("sha256").update(data).digest("hex");
if (workspace) {
  // Never send commit contents through the model or the agent tool transport.
  const file = path.join(workspace, ".reviewed-" + sha256 + ".json");
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
} else if (!summary) {
  process.stdout.write(data);
}
console.error(JSON.stringify({head, parent, tree: commit.slice(5,45), bytes: data.length, sha256, files: files.length}));
