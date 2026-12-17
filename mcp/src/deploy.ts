// Deploying a program from files on this machine (program_deploy_preview, upload_program_code, create_program): what is read
// and checked here before anything is signed, and the digest that ties the two signing steps to what the preview showed.
//   - a file is read only if it's a regular file within its size cap (checked on the open descriptor, before its bytes are read);
//   - the code must be WebAssembly 1.0 whose exports are `memory` and `bk_<method>` functions (rule 12 of the chain's upload
//     validation, node/vm/src/validate.rs); the rest of that validation runs only in `blockula program build` / `upload` and on chain;
//   - the interface is docs/PROGRAMS-V0.md §3.4's JSON (the CLI's `--interface`), encoded here to format 1 by a port of
//     node/vm/src/interface.rs (every rule of §3.2 kept, so only bytes the chain decodes are signed) and matched with the code's
//     exports one to one (§3.3);
//   - nothing in an error quotes a file's contents, but for names that are identifiers.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { MAX_PROGRAM_CODE_BYTES, MAX_PROGRAM_INTERFACE_BYTES, methodSelector, type ProgramMethod, type ProgramType } from "@blockula/sdk";

/** Said by every refusal here: these run before any signature. */
const UNSIGNED = "Nothing was signed.";

/**
 * A local file's bytes: an absolute path to a regular file of 1 to `max` bytes. Its kind and size are read from the open
 * descriptor (opened without blocking, so a pipe or a device is refused instead of read), and at most `max` + 1 bytes are
 * ever read, so a file that grows meanwhile is refused too.
 */
export function readLocalFile(path: string, max: number, what: string): Uint8Array {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw new Error(`${what} is named by an absolute path to a file on this machine. ${UNSIGNED}`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    throw new Error(`${what} can't be read (${String((e as NodeJS.ErrnoException)?.code ?? "error")}). ${UNSIGNED}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${what} isn't a regular file. ${UNSIGNED}`);
    if (st.size === 0) throw new Error(`${what} is empty. ${UNSIGNED}`);
    if (st.size > max) throw new Error(`${what} is ${st.size} bytes, past the ${max} the chain takes. ${UNSIGNED}`);
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
      if (n > max) throw new Error(`${what} is past the ${max} bytes the chain takes. ${UNSIGNED}`);
    }
    return new Uint8Array(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

const IDENT = /^[a-z][a-z0-9_]{0,31}$/;

/** Reads a WebAssembly module's bytes in order, refusing to read past their end. */
class WasmReader {
  at = 0;
  constructor(readonly bytes: Uint8Array, readonly end = bytes.length) {}
  byte(): number {
    if (this.at >= this.end) throw new Error("it ends inside a field");
    return this.bytes[this.at++];
  }
  /** An unsigned LEB128 u32. */
  u32(): number {
    let out = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = this.byte();
      out += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) {
        if (out > 0xffff_ffff) break;
        return out;
      }
    }
    throw new Error("a number in it is past 32 bits");
  }
  take(n: number): Uint8Array {
    if (n > this.end - this.at) throw new Error("it ends inside a field");
    const out = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
}

/**
 * The method names a program's code exports (its `bk_<name>` function exports, without the prefix, sorted), after checking it's
 * a WebAssembly 1.0 binary whose sections are well formed and whose exports are only what the chain allows: `memory`, and
 * functions named `bk_` and an identifier. Anything else is refused here as the chain would refuse it (and charge the upload).
 * This is not the chain's whole validation (no floats, limits, imports of known host functions, …): that's `blockula program
 * build` and `blockula program upload`'s, and the chain's.
 */
export function wasmExports(wasm: Uint8Array, what = "the code"): string[] {
  const refuse = (why: string) => new Error(`${what} isn't a program the chain would take: ${why}. ${UNSIGNED}`);
  if (wasm.length > MAX_PROGRAM_CODE_BYTES) throw refuse(`it's ${wasm.length} bytes, past ${MAX_PROGRAM_CODE_BYTES}`);
  if (wasm.length < 8 || wasm[0] !== 0x00 || wasm[1] !== 0x61 || wasm[2] !== 0x73 || wasm[3] !== 0x6d) throw refuse("it isn't WebAssembly (no \\0asm header)");
  if (wasm[4] !== 1 || wasm[5] !== 0 || wasm[6] !== 0 || wasm[7] !== 0) throw refuse("it isn't WebAssembly 1.0 (a component, or another version)");
  const methods: string[] = [];
  let memory = false;
  let seenExports = false;
  try {
    const r = new WasmReader(wasm);
    r.at = 8;
    while (r.at < wasm.length) {
      const id = r.byte();
      const size = r.u32();
      const body = r.take(size);
      if (id !== 7) continue;
      if (seenExports) throw new Error("it has two export sections");
      seenExports = true;
      const s = new WasmReader(wasm, body.byteOffset - wasm.byteOffset + body.length);
      s.at = body.byteOffset - wasm.byteOffset;
      const count = s.u32();
      for (let i = 0; i < count; i++) {
        const name = Buffer.from(s.take(s.u32())).toString("latin1");
        const kind = s.byte();
        s.u32();
        if (name === "memory") {
          if (kind !== 2) throw new Error("its export \"memory\" isn't the memory");
          memory = true;
          continue;
        }
        const method = name.startsWith("bk_") ? name.slice(3) : "";
        if (!IDENT.test(method)) throw new Error("it has an export that is neither \"memory\" nor bk_ and a method name ([a-z][a-z0-9_]{0,31})");
        if (kind !== 0) throw new Error(`its export bk_${method} isn't a function`);
        if (methods.includes(method)) throw new Error(`it exports bk_${method} twice`);
        methods.push(method);
      }
      if (s.at !== s.end) throw new Error("its export section has bytes after its last export");
    }
  } catch (e) {
    throw refuse(String((e as Error).message));
  }
  if (!memory) throw refuse("it doesn't export its memory as \"memory\"");
  if (methods.length === 0) throw refuse("it exports no method (no bk_ function)");
  if (methods.length > 64) throw refuse("it exports more than 64 methods");
  return methods.sort();
}

// ---- the interface: §3.4's JSON to format-1 bytes (node/vm/src/interface.rs, node/src/programs/interface_json.rs) ----

const SCALARS = ["u8", "u16", "u32", "u64", "u128", "i64", "i128", "bool", "fang", "address", "name", "hash32"];
const MAX_METHODS = 64;
const MAX_ARGS = 16;
const MAX_NESTING = 4;
const MAX_BYTES_MAX = 32_768;
const MAX_TEXT_MAX = 32_768;
const MAX_VEC_MAX = 1_024;

/** An interface read from a local file: its format-1 bytes (what an upload carries and `interface_hash` names) and its methods. */
export interface LocalInterface {
  bytes: Uint8Array;
  /** As `/api/program` would serve them: names are the deployer's (this file's author's). */
  methods: ProgramMethod[];
  /** The `init` method, if it declares one: a create then runs it, and only then. */
  init: ProgramMethod | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const whole = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

/** The keys of `o`, which must all be in `allowed` (the JSON form is strict: an unknown key is refused) and include `required`. */
function keysOf(o: Record<string, unknown>, allowed: string[], required: string[], where: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new Error(`${where} has a key the interface format doesn't (its keys are ${allowed.join(", ")})`);
  for (const k of required) if (!(k in o)) throw new Error(`${where} has no ${k}`);
}

function encodeType(t: unknown, out: number[], layers: number, where: string): ProgramType {
  if (typeof t === "string") {
    const tag = SCALARS.indexOf(t);
    if (tag < 0) throw new Error(`${where} isn't a type an interface has (${SCALARS.join(", ")}, or bytes, text, option, vec)`);
    out.push(tag + 1);
    return t;
  }
  if (!isObject(t) || Object.keys(t).length !== 1) throw new Error(`${where} isn't a type: a name, or one of { "bytes": max }, { "text": max }, { "option": type }, { "vec": [type, max] }`);
  const [key, v] = Object.entries(t)[0];
  const le = (n: number, width: number) => {
    for (let i = 0; i < width; i++) out.push(Math.floor(n / 2 ** (8 * i)) & 0xff);
  };
  const layer = () => {
    if (layers === MAX_NESTING) throw new Error(`${where}: types nest at most ${MAX_NESTING} option or vec layers deep`);
    return layers + 1;
  };
  switch (key) {
    case "bytes":
      if (!whole(v, 1, MAX_BYTES_MAX)) throw new Error(`${where}: a bytes type's max is 1 to ${MAX_BYTES_MAX}`);
      out.push(13);
      le(v, 4);
      return { bytes: v };
    case "text":
      if (!whole(v, 1, MAX_TEXT_MAX)) throw new Error(`${where}: a text type's max is 1 to ${MAX_TEXT_MAX}`);
      out.push(14);
      le(v, 2);
      return { text: v };
    case "option": {
      out.push(15);
      return { option: encodeType(v, out, layer(), where) };
    }
    case "vec": {
      if (!Array.isArray(v) || v.length !== 2 || !whole(v[1], 1, MAX_VEC_MAX)) throw new Error(`${where}: a vec type is [type, max], its max 1 to ${MAX_VEC_MAX}`);
      out.push(16);
      const of = encodeType(v[0], out, layer(), where);
      le(v[1], 2);
      return { vec: [of, v[1]] };
    }
    default:
      throw new Error(`${where} isn't a type: bytes, text, option and vec are the ones written as objects`);
  }
}

function ident(v: unknown, what: string, out: number[]): string {
  if (typeof v !== "string" || !IDENT.test(v)) throw new Error(`${what} isn't an identifier ([a-z][a-z0-9_]*, 1 to 32 characters)`);
  out.push(v.length, ...Buffer.from(v, "ascii"));
  return v;
}

/**
 * The format-1 bytes of the interface §3.4's JSON `text` describes, with its methods: what `blockula program interface encode`
 * prints for the same file. Refused when it breaks a rule of §3.2 (methods strictly ascending by name, at most one init, a view
 * isn't payable, an init returns nothing, …), as the chain refuses the bytes. Errors quote only names that are identifiers.
 */
export function encodeInterfaceJson(text: string, what = "the interface"): LocalInterface {
  const refuse = (why: string) => new Error(`${what} isn't an interface the chain would take: ${why}. ${UNSIGNED}`);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw refuse("it isn't JSON (docs/PROGRAMS-V0.md §3.4's form: { \"format\": 1, \"methods\": [...] })");
  }
  try {
    if (!isObject(json)) throw new Error("it isn't an object with format and methods");
    keysOf(json, ["format", "methods"], ["format", "methods"], "it");
    if (json.format !== 1) throw new Error("its format isn't 1, the only one this release writes");
    const list = json.methods;
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_METHODS) throw new Error(`it has ${Array.isArray(list) ? list.length : "no"} methods: 1 to ${MAX_METHODS}`);
    const out: number[] = [1, list.length];
    const methods: ProgramMethod[] = [];
    const selectors = new Set<string>();
    for (const [i, m] of list.entries()) {
      if (!isObject(m)) throw new Error(`method ${i + 1} isn't an object`);
      keysOf(m, ["name", "kind", "payable", "args", "returns"], ["name", "kind", "payable", "args"], `method ${i + 1}`);
      const name = ident(m.name, `method ${i + 1}'s name`, out);
      const before = methods.at(-1)?.untrusted_name;
      if (before !== undefined && before >= name) throw new Error(`method ${name} isn't after the one before it: methods are strictly ascending by name`);
      const kind = m.kind;
      if (kind !== "call" && kind !== "view" && kind !== "init") throw new Error(`method ${name}'s kind isn't call, view or init`);
      if (typeof m.payable !== "boolean") throw new Error(`method ${name}'s payable isn't true or false`);
      if (m.payable && kind === "view") throw new Error(`view method ${name} is payable: a view takes no value`);
      if (kind === "init" && methods.some((x) => x.kind === "init")) throw new Error(`method ${name} is a second init method: at most one`);
      out.push(kind === "call" ? 0 : kind === "view" ? 1 : 2, m.payable ? 1 : 0);
      if (!Array.isArray(m.args) || m.args.length > MAX_ARGS) throw new Error(`method ${name} has ${Array.isArray(m.args) ? m.args.length : "no list of"} arguments: at most ${MAX_ARGS}`);
      out.push(m.args.length);
      const args: ProgramMethod["args"] = [];
      for (const [j, a] of m.args.entries()) {
        if (!isObject(a)) throw new Error(`method ${name}'s argument ${j + 1} isn't an object`);
        keysOf(a, ["name", "type"], ["name", "type"], `method ${name}'s argument ${j + 1}`);
        const arg = ident(a.name, `method ${name}'s argument ${j + 1}'s name`, out);
        if (args.some((x) => x.untrusted_name === arg)) throw new Error(`method ${name} has two arguments named ${arg}`);
        args.push({ untrusted_name: arg, type: encodeType(a.type, out, 0, `method ${name}'s argument ${arg}`) });
      }
      let returns: ProgramType | null = null;
      if (m.returns === null || m.returns === undefined) out.push(0);
      else {
        if (kind === "init") throw new Error(`init method ${name} has a return type: an initializer returns nothing`);
        out.push(1);
        returns = encodeType(m.returns, out, 0, `method ${name}'s return type`);
      }
      const selector = methodSelector(name);
      if (selectors.has(selector)) throw new Error(`method ${name}'s selector is another method's`);
      selectors.add(selector);
      methods.push({ untrusted_name: name, selector, kind, payable: m.payable, args, returns });
    }
    if (out.length > MAX_PROGRAM_INTERFACE_BYTES) throw new Error(`it encodes to ${out.length} bytes: at most ${MAX_PROGRAM_INTERFACE_BYTES}`);
    return { bytes: Uint8Array.from(out), methods, init: methods.find((x) => x.kind === "init") ?? null };
  } catch (e) {
    throw refuse(String((e as Error).message));
  }
}

/** The first way an interface's methods and its code's exports differ (§3.3: they match one to one), or null. */
export function exportsMismatch(methods: ProgramMethod[], exports: string[]): string | null {
  const names = methods.map((m) => m.untrusted_name);
  const missing = names.find((n) => !exports.includes(n));
  if (missing !== undefined) return `the interface's method ${missing} has no bk_${missing} export in the code`;
  const extra = exports.find((e) => !names.includes(e));
  return extra === undefined ? null : `the code's export bk_${extra} has no method in the interface`;
}

/**
 * The fee a deploy step is signed with when the caller names none: what it costs at the chain's rates now and ten percent more,
 * the margin a deposit's limit gets (the SDK's `depositWithMargin`), room for the rates to move between the preview and the
 * signature. Only what the including block charges is taken; the rest of it comes back.
 */
export const feeWithMargin = (fee: bigint): bigint => fee + fee / 10n;

/** Everything a deploy is: what `deployDigest` binds. Amounts are drops, as decimal strings. */
export interface DeployBound {
  chain_id: string;
  genesis_hash: string;
  /** The account that signs both steps: this agent's own. */
  account: string;
  wasm_hash: string;
  interface_hash: string;
  /** The most the upload may bond. */
  upload_storage_limit: string;
  /** The fee the upload is signed with: the most it can be charged, its fuel included. */
  upload_max_fee: string;
  /** The initializer a create runs (the interface's), with its input (hex) and value; null without one. */
  init: { method: string; input: string; value: string } | null;
  /** Fuel the initializer may run (0 without one). */
  fuel_limit: string;
  /** The most the create may bond: the record's deposit and the initializer's writes. */
  create_storage_limit: string;
  /** The fee the create is signed with: the most it can be charged, its fuel included. */
  create_max_fee: string;
  /** Who may upgrade the program (null: nobody, ever), with what notice and policy. */
  authority: string | null;
  upgrade_delay_blocks: number;
  policy: "open" | "additive";
  accepts_transfers: boolean;
}

/**
 * The deploy digest: SHA-256 over a fixed-order list of everything in `DeployBound`, as 64 lowercase hex. It's this MCP's own
 * commitment (no chain value): program_deploy_preview returns it with what it showed, and the signing steps recompute it from the
 * files and arguments they're given and sign only when it's the same.
 */
export function deployDigest(b: DeployBound): string {
  const fields = ["blockula mcp deploy v1", b.chain_id, b.genesis_hash, b.account, b.wasm_hash, b.interface_hash, b.upload_storage_limit, b.upload_max_fee, b.init === null ? null : [b.init.method, b.init.input, b.init.value], b.fuel_limit, b.create_storage_limit, b.create_max_fee, b.authority, b.upgrade_delay_blocks, b.policy, b.accepts_transfers];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/** The most bytes read of a code file: the chain's cap on a program's code. */
export const DEPLOY_CODE_MAX = MAX_PROGRAM_CODE_BYTES;
/**
 * The most bytes read of an interface's JSON file. JSON is wordier than the format-1 bytes it describes, which are what the
 * chain caps (`MAX_PROGRAM_INTERFACE_BYTES`, held by `encodeInterfaceJson`): 16 times that is room for any interface that fits.
 */
export const DEPLOY_INTERFACE_JSON_MAX = 16 * MAX_PROGRAM_INTERFACE_BYTES;

/** An interface file's text: UTF-8, or refused. */
export function interfaceText(bytes: Uint8Array, what = "the interface"): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${what} isn't UTF-8 text: it's the interface as JSON (the .iface.json file), not its encoded bytes. ${UNSIGNED}`);
  }
}
