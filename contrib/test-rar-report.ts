// Compares what libarchive unpacks from all .cbr and .rar files in a directory
// with what unrar does.
//
//   bun contrib/test-rar-report.ts DIR --unrar PATH --sha1 PATH [--jobs N] [--only TEXT] [--new | --failed]
//
// --sha1 is the test-rar-sha1 program, built with cmake -DENABLE_TEST_RAR=ON.
// --only is for the archives with TEXT in their path, --new for those that
// aren't in the report yet, to go on after an interrupted run. --failed is for
// those in the report with files unrar failed on, to unpack them with it again.
//
// DIR/libarchive-report.txt has for each archive its path relative to DIR, the
// SHA-1 and the name of each file in it as unpacked by unrar, and the verdict:
//
//   dir/name.cbr
//     <sha1> <name>
//     unrar-failed <name>
//   +match
//
// or -match if libarchive doesn't unpack all of the files with a SHA-1 to the
// same. An archive that is in the report already isn't unpacked with unrar
// again, so later runs need no unrar unless there are new archives.
// DIR/libarchive-broken.txt has the archives with -match, and why.
//
// Files that don't start like a RAR file, whatever their name, are ignored: they
// are never in the report or a failure, only counted by type at the end. Volumes
// other than the first are left out too.

import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, sep } from "node:path";

type Item = { sha1: string; name: string }; // sha1 is "" when unrar failed
type Archive = { path: string; items: Item[]; match?: boolean; why?: string };

const args = process.argv.slice(2);
function option(name: string, def = ""): string {
  const i = args.indexOf(name);
  return i < 0 ? def : args.splice(i, 2)[1];
}
const UNRAR = option("--unrar", "unrar");
const SHA1 = option("--sha1", "test-rar-sha1");
const JOBS = parseInt(option("--jobs", "6"));
const ONLY = option("--only");
const NEW = args.includes("--new") && args.splice(args.indexOf("--new"), 1).length > 0;
const FAILED = args.includes("--failed") && args.splice(args.indexOf("--failed"), 1).length > 0;
const DIR = args[0];
if (!DIR) {
  console.error("usage: bun test-rar-report.ts DIR --unrar PATH --sha1 PATH [--jobs N] [--only TEXT] [--new | --failed]");
  process.exit(2);
}
const REPORT = join(DIR, "libarchive-report.txt");
const BROKEN = join(DIR, "libarchive-broken.txt");
const TIMEOUT = 15 * 60 * 1000;

function readReport(): Map<string, Archive> {
  const res = new Map<string, Archive>();
  if (!existsSync(REPORT)) return res;
  let cur: Archive | undefined;
  for (const line of readFileSync(REPORT, "utf8").split("\n")) {
    if (line === "") continue;
    if (line === "+match" || line === "-match") {
      // without a verdict an archive isn't complete
      if (cur) res.set(cur.path, { ...cur, match: line === "+match" });
      cur = undefined;
    } else if (line.startsWith("  ")) {
      const i = line.indexOf(" ", 2);
      const sha1 = line.slice(2, i);
      cur?.items.push({ sha1: sha1 === "unrar-failed" ? "" : sha1, name: line.slice(i + 1) });
    } else {
      cur = { path: line, items: [] };
    }
  }
  return res;
}

function format(a: Archive): string {
  const items = a.items.map((it) => "  " + (it.sha1 || "unrar-failed") + " " + it.name + "\n");
  return a.path + "\n" + items.join("") + (a.match ? "+match" : "-match") + "\n";
}

function writeAtomic(path: string, text: string) {
  writeFileSync(path + ".tmp", text);
  renameSync(path + ".tmp", path);
}

function* walk(rel: string): Generator<string> {
  const entries = readdirSync(join(DIR, rel), { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of entries) {
    const path = rel ? rel + "/" + e.name : e.name;
    if (e.isDirectory()) yield* walk(path);
    else if (/\.(cbr|rar)$/i.test(e.name)) yield path;
  }
}

// by the first bytes, in hex
const SIGNATURES: [string, string][] = [
  ["526172211a0700", "rar"], // 1.5 to 4
  ["526172211a070100", "rar"], // 5 and later
  ["504b0304", "zip"],
  ["504b0506", "zip"], // no files
  ["504b0708", "zip"], // split
  ["377abcaf271c", "7z"],
  ["25504446", "pdf"],
  ["1f8b", "gzip"],
  ["425a68", "bzip2"],
  ["fd377a585a00", "xz"],
  ["41542654464f524d", "djvu"],
  ["ffd8ff", "jpeg"],
  ["89504e47", "png"],
  ["47494638", "gif"],
  ["4d5a", "exe"],
];

function fileType(path: string): string {
  const buf = Buffer.alloc(262);
  const fd = openSync(path, "r");
  const n = readSync(fd, buf, 0, buf.length, 0);
  closeSync(fd);
  if (n === 0) return "empty";
  const hex = buf.toString("hex", 0, n);
  const found = SIGNATURES.find(([start]) => hex.startsWith(start));
  if (found) return found[1];
  if (buf.toString("latin1", 257, 262) === "ustar") return "tar";
  if (buf.toString("latin1", 7, 14) === "**ACE**") return "ace";
  if (/^0+$/.test(hex)) return "zeros";
  return "unknown";
}

type Run = { code: number; out: Uint8Array };
async function run(cmd: string[]): Promise<Run> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const timer = setTimeout(() => p.kill(), TIMEOUT);
  const out = new Uint8Array(await new Response(p.stdout).arrayBuffer());
  const code = await p.exited;
  clearTimeout(timer);
  return { code, out };
}

const SWITCHES = ["-cfg-", "-p-", "-c-"];
const crcOf = (data: Uint8Array) => Bun.hash.crc32(data).toString(16).padStart(8, "0");
const sha1Of = (data: Uint8Array) => createHash("sha1").update(data).digest("hex");

type Listed = { name: string; size: number; crc: string }; // crc is "" if not listed
function parseList(text: string): Listed[] {
  const res: Listed[] = [];
  let name = "";
  let type = "";
  for (const line of text.split(/\r?\n/)) {
    // s: the name of the icon of a Mac OS folder ends with a CR
    const m = line.match(/^ *(Name|Type|Size|CRC32): (.*)$/s);
    if (!m) continue;
    if (m[1] === "Name") {
      name = m[2];
      type = "";
    } else if (m[1] === "Type") {
      type = m[2];
      if (type !== "Directory") res.push({ name: name.replaceAll("\\", "/"), size: -1, crc: "" });
    } else if (type !== "" && type !== "Directory") {
      if (m[1] === "Size") res[res.length - 1].size = parseInt(m[2]);
      else res[res.length - 1].crc = m[2].toLowerCase();
    }
  }
  return res;
}

// what unrar unpacks, or an error
async function unpackWithUnrar(path: string): Promise<Item[] | string> {
  const list = await run([UNRAR, "lt", "-scFR", ...SWITCHES, path]);
  const text = new TextDecoder().decode(list.out);
  if (/^Details: .*volume/m.test(text) && !/^Details: .*volume 1\b/m.test(text)) return "not the first volume";
  const files = parseList(text);
  // the files one after the other
  const all = await run([UNRAR, "p", "-inul", ...SWITCHES, path]);
  const total = files.reduce((n, f) => n + f.size, 0);
  if (list.code === 0 && all.code === 0 && files.every((f) => f.size >= 0) && total === all.out.length) {
    let pos = 0;
    return files.map((f) => {
      const sha1 = sha1Of(all.out.subarray(pos, pos + f.size));
      pos += f.size;
      return { sha1, name: f.name };
    });
  }
  if (files.length === 0) return "unrar can't list it";
  // unrar also fails for damage that isn't in the files, so check each of them.
  // They stay in memory: some names in archives aren't possible on disk.
  // What is left of a broken header is listed as an empty file without a name.
  const good = (f: Listed, data: Uint8Array, code: number) =>
    f.name !== "" && data.length === f.size && (f.crc ? crcOf(data) === f.crc : code === 0);
  const items: Item[] = [];
  let pos = 0;
  for (const f of files) {
    let data = all.out.subarray(pos, pos + f.size);
    let ok = total === all.out.length && good(f, data, all.code);
    pos += f.size;
    if (!ok && total !== all.out.length && f.size >= 0) {
      // only a part of a damaged file is printed, so it isn't known where the
      // others start: print them one by one
      const same = files.filter((o) => o.name === f.name);
      const one = await run([UNRAR, "p", "-inul", "-@", ...SWITCHES, path, f.name.replaceAll("/", sep)]);
      const start = same.slice(0, same.indexOf(f)).reduce((n, o) => n + o.size, 0);
      data = one.out.subarray(start, start + f.size);
      ok = good(f, data, one.code);
    }
    items.push({ sha1: ok ? sha1Of(data) : "", name: f.name });
  }
  return items;
}

// sets match and why
async function checkLibarchive(a: Archive) {
  const res = await run([SHA1, join(DIR, a.path)]);
  const got: { result: string; name: string }[] = [];
  let fatal = "";
  for (const line of new TextDecoder().decode(res.out).split("\n")) {
    if (line === "") continue;
    const i = line.lastIndexOf("\t");
    const result = line.slice(0, i);
    if (result.startsWith("fatal ")) fatal = result.slice(6);
    else got.push({ result, name: line.slice(i + 1).replaceAll("\\", "/") });
  }
  const why: string[] = [];
  if (res.code !== 0 && res.code !== 1) why.push("crashed or timed out: exit code " + res.code);
  a.items.forEach((it, i) => {
    if (!it.sha1) return;
    const g = got[i];
    if (!g) why.push("missing: " + it.name);
    else if (g.result.startsWith("error ")) why.push(g.result.slice(6) + ": " + it.name);
    else if (g.result !== it.sha1) why.push("different data: " + it.name);
    else if (g.name !== it.name) why.push("different name: " + it.name + " is " + g.name);
  });
  if (got.length > a.items.length) why.push("extra files: " + (got.length - a.items.length));
  a.match = why.length === 0;
  if (!a.match && fatal) why.unshift("stopped: " + fatal);
  a.why = why.slice(0, 3).join("\n  ") + (why.length > 3 ? "\n  and " + (why.length - 3) + " more" : "");
}

const old = readReport();
const done = new Map(old);
const ignored = new Map<string, string[]>(); // not RAR files, by type
const skipped = new Map<string, string[]>(); // RAR files not tested, by reason
const results: Archive[] = [];
console.log(old.size + " archives in the report");

// shared by the workers, so that testing starts before all is listed
const paths = walk("");
let finished = 0;
async function worker() {
  for (let n = paths.next(); !n.done; n = paths.next()) {
    const path = n.value;
    if (!path.includes(ONLY) || (NEW && old.has(path))) continue;
    if (FAILED && !old.get(path)?.items.some((it) => !it.sha1)) continue;
    const full = join(DIR, path);
    const skip = (why: string) => skipped.set(why, [...(skipped.get(why) ?? []), path]);
    try {
      const type = fileType(full);
      if (type !== "rar") {
        ignored.set(type, [...(ignored.get(type) ?? []), path]);
        done.delete(path); // in case it was a RAR file before
        continue;
      }
      const known = old.get(path);
      const items = known && !FAILED ? known.items : await unpackWithUnrar(full);
      if (typeof items === "string") {
        skip(items);
        continue;
      }
      const a: Archive = { path, items };
      await checkLibarchive(a);
      // appended, so that an interrupted run goes on from here
      if (!known) appendFileSync(REPORT, format(a));
      done.set(path, a);
      results.push(a);
      if (!a.match) console.log("-match " + path + "\n  " + a.why);
    } catch (e) {
      skip("failed to test: " + e);
    } finally {
      if (++finished % 200 === 0) console.log(finished + " done, at " + path);
    }
  }
}
await Promise.all(Array.from({ length: JOBS }, worker));

const sorted = [...done.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
writeAtomic(REPORT, sorted.map(format).join(""));
const broken = sorted.filter((a) => !a.match);
// with --only the reason for the others isn't known
writeAtomic(BROKEN, broken.map((a) => a.path + "\n" + (a.why ? "  " + a.why + "\n" : "")).join(""));

const failed = results.filter((a) => !a.match).length;
const unrarFailed = results.filter((a) => a.items.some((it) => !it.sha1)).length;
console.log("tested " + results.length + ": " + (results.length - failed) + " match, " + failed + " don't");
console.log("unrar can't unpack all files of " + unrarFailed);
function printList(title: string, list: string[]) {
  console.log(title);
  for (const p of list.slice(0, 20)) console.log("    " + p);
  if (list.length > 20) console.log("    and " + (list.length - 20) + " more");
}
for (const [why, list] of skipped) printList("not tested, " + why + ": " + list.length, list);
const count = [...ignored.values()].reduce((n, list) => n + list.length, 0);
console.log("ignored " + count + " files that aren't RAR files");
for (const [type, list] of ignored) printList("  " + type + ": " + list.length, type === "zip" ? [] : list);
