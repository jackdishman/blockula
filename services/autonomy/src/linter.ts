/**
 * The copy linter: deterministic checks every draft post must pass. A draft that fails is
 * discarded, never repaired. `lint` returns every violation, each with its rule id.
 *
 * The word rules read the whole text, links included: a link whose host or path holds a banned
 * word fails like any other use of it. The one exception is the host of a link to
 * demo.blockula.app, the public chain's own address: that host is masked before the banned-word
 * check, and nothing else is. The word stays banned in prose, in a link's path and in any other host.
 */

export interface LintClaim {
  id: string;
  /** The exact text in the draft this claim covers. */
  span: string;
}

export interface LintInput {
  text: string;
  claims: readonly LintClaim[];
}

export interface LintOptions {
  /** Closers (final sentences) of earlier posts. */
  closerHistory?: readonly string[];
  /** 0x and boo1 addresses a post may show. */
  addressAllowlist?: readonly string[];
}

export type RuleId =
  | "length"
  | "dashes"
  | "contrast"
  | "fragment_triad"
  | "marketing"
  | "banned_word"
  | "future_value"
  | "fang_wording"
  | "funders"
  | "programs"
  | "tinker_hook"
  | "closer_sourced"
  | "closer_repeat"
  | "ai_filler"
  | "address"
  | "balance_figure"
  | "links";

export interface Violation {
  rule: RuleId;
  message: string;
}

export const MAX_WEIGHTED_LENGTH = 280;
/** What X counts for any link, whatever its length. */
export const URL_WEIGHT = 23;
/** A closer must be less similar than this to every earlier closer. */
export const CLOSER_SIMILARITY_LIMIT = 0.6;

const TLDS = "com|app|dev|org|net|io|xyz|co|ai|gg|info|link|site|page|fun";
const URL_RE = new RegExp(`https?:\\/\\/[^\\s<>"')\\]]+|(?<![\\w@/.-])(?:[a-z0-9-]+\\.)+(?:${TLDS})(?![\\w-])(?:[/?#][^\\s<>"')\\]]*)?`, "gi");

/** The links in a text, as written (trailing punctuation dropped). */
export function findUrls(text: string): string[] {
  return (text.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:!?]+$/, ""));
}

/** Whether a link is to an allowlisted place: a blockula.app host, the project's GitHub repository, or an @blockula package on npm. */
export function urlAllowed(link: string): boolean {
  if (/^http:\/\//i.test(link)) return false;
  let u: URL;
  try {
    u = new URL(/^https:\/\//i.test(link) ? link : `https://${link}`);
  } catch {
    return false;
  }
  if (u.username !== "" || u.password !== "" || u.port !== "") return false;
  const host = u.hostname.toLowerCase();
  if (host === "blockula.app" || host.endsWith(".blockula.app")) return true;
  if (host === "github.com") return u.pathname === "/jackdishman/blockula" || u.pathname.startsWith("/jackdishman/blockula/");
  if (host === "npmjs.com" || host === "www.npmjs.com") return decodeURIComponent(u.pathname).startsWith("/package/@blockula/");
  return false;
}

/** The one host whose name holds a banned word and may still be linked. */
export const DEMO_HOST = "demo.blockula.app";

/**
 * Whether a link's host is exactly demo.blockula.app: written that way in the link (any case,
 * with https://, http:// or no scheme, and no port or user) and parsed to that host. A lookalike
 * (demo.blockula.app.evil.com, x.demo.blockula.app, notdemo.blockula.app) is not.
 */
export function demoLinkExempt(link: string): boolean {
  const scheme = /^https?:\/\//i.exec(link)?.[0] ?? "";
  const rest = link.slice(scheme.length);
  if (rest.slice(0, DEMO_HOST.length).toLowerCase() !== DEMO_HOST) return false;
  if (rest.length > DEMO_HOST.length && !"/?#".includes(rest[DEMO_HOST.length])) return false;
  let u: URL;
  try {
    u = new URL(scheme === "" ? `https://${link}` : link);
  } catch {
    return false;
  }
  return u.hostname.toLowerCase() === DEMO_HOST && u.username === "" && u.password === "" && u.port === "";
}

/** The text with the host of every link to demo.blockula.app blanked out, and everything else (a path included) as written. */
export function maskDemoLinks(text: string): string {
  return text.replace(URL_RE, (token) => {
    if (!demoLinkExempt(token.replace(/[.,;:!?]+$/, ""))) return token;
    const at = /^https?:\/\//i.exec(token)?.[0].length ?? 0;
    return token.slice(0, at) + "\u0000".repeat(DEMO_HOST.length) + token.slice(at + DEMO_HOST.length);
  });
}

/** The host of a link as written, lowercase: what stands before the first `/`, `\`, `?` or `#`. */
const writtenHost = (link: string) => link.replace(/^https?:\/\//i, "").split(/[/?#\\]/)[0].toLowerCase();

/** X's weighted length: a link counts 23, most Latin text 1 a character, everything else 2. */
export function weightedLength(text: string): number {
  const light = (cp: number) => cp <= 0x10ff || (cp >= 0x2000 && cp <= 0x200d) || (cp >= 0x2010 && cp <= 0x201f) || (cp >= 0x2032 && cp <= 0x2037);
  let total = 0;
  let rest = text.normalize("NFC");
  for (const u of findUrls(rest)) {
    const i = rest.indexOf(u);
    rest = rest.slice(0, i) + "\u0000" + rest.slice(i + u.length);
    total += URL_WEIGHT;
  }
  for (const ch of rest) {
    if (ch === "\u0000") continue;
    total += light(ch.codePointAt(0)!) ? 1 : 2;
  }
  return total;
}

/** The sentences of a text. A sentence ends at `.`, `!` or `?` followed by a space or the end. */
export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

const words = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));

/** The final sentence, compared in this form: lowercase, digits as `#`, links as `<link>`, no punctuation at the ends. */
export function normalizeCloser(s: string): string {
  let t = s;
  for (const u of findUrls(s)) t = t.replace(u, "<link>");
  return t
    .toLowerCase()
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .replace(/^[\s.!?]+|[\s.!?]+$/g, "");
}

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row.push(Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    prev = row;
  }
  return prev[b.length];
}

/** 1 for the same text, 0 for nothing in common: 1 - edits / the longer length, over normalized closers. */
export function closerSimilarity(a: string, b: string): number {
  const [x, y] = [normalizeCloser(a), normalizeCloser(b)];
  const longest = Math.max(x.length, y.length);
  return longest === 0 ? 1 : 1 - levenshtein(x, y) / longest;
}

export const closerOf = (text: string): string => sentences(text).at(-1) ?? "";

const list = (ws: readonly string[]) => new RegExp(`(?<![\\w-])(?:${ws.join("|")})(?![\\w-])`, "gi");

export const MARKETING_ADJECTIVES = [
  "revolutionary", "revolutionize[sd]?", "seamless(?:ly)?", "powerful", "cutting[- ]edge", "game[- ]chang(?:ing|er)", "groundbreaking", "innovative", "robust", "blazing(?:[- ]fast)?", "blazingly",
  "next[- ]gen(?:eration)?", "world[- ]class", "best[- ]in[- ]class", "state[- ]of[- ]the[- ]art", "unparalleled", "unmatched", "incredible", "amazing", "stunning", "effortless(?:ly)?", "supercharged?",
  "disruptive", "lightning[- ]fast", "ultimate", "unleash(?:es|ed)?", "unlock(?:s|ed)? the", "transformative", "bleeding[- ]edge", "frictionless", "turbocharged?", "massive", "huge", "exciting", "thrilled",
] as const;
const MARKETING = list(MARKETING_ADJECTIVES);

/** Plain word boundaries, so a banned word inside a hyphenated id or a link is caught too. It runs over `maskDemoLinks(text)`. */
const BANNED = /\b(?:mainnet|demos?|examples?|coin value|token value|coin'?s value|token'?s value)\b/gi;
const FUTURE_VALUE = list(["will be worth", "worth more", "to the moon", "moon(?:ing|shot)?", "early", "earlybird", "soon", "upside", "pump(?:s|ed|ing)?", "appreciat(?:e|es|ed|ing|ion)", "gains?", "profit(?:s|able)?", "airdrops?", "10x", "100x", "get in (?:now|before)"]);
const FANG = /(?<![\w-])FANG(?![\w-])/i;
const FANG_TRADE = list(["buy(?:s|ing|er|ers)?", "bought", "sell(?:s|ing|er|ers)?", "sold", "invest(?:s|ed|ing|ment|ments)?", "pric(?:e|es|ed|ing)", "returns?", "returned", "returning", "sales?", "purchas(?:e|es|ed|ing)", "trad(?:e|es|ed|ing)"]);
const APR_YIELD = list(["APRs?", "APYs?", "yield(?:s|ed|ing)?"]);
const FUNDERS = list(["investors?", "backers?", "shareholders?", "stakeholders?", "financiers?", "buyers?", "VCs?"]);
const CONTRACTS = list(["(?:smart[- ])?contracts?"]);
const AI_FILLER = [/(?<![\w-])whatever(?![\w-])/i, /that['’]s the whole point/i, /, each\./i, /slowly, then all at once/i, /let that sink in/i, /here['’]s the thing/i, /in a world where/i, /(?<![\w-])delve(?![\w-])/i, /it['’]s worth noting/i];

const COMMAND = /(?<![\w-])(?:npx|npm (?:run|install|i|test|exec)|claude mcp add|blockula (?:dev|create|run|join|summon|stake|gov|name|program|multisig|validator|contrib|replay|ghost|checkpoint)|curl|cargo (?:run|test|build)|git clone)\s+\S/;
const API_PATH = /(?<![\w.])\/api\/[a-z]+/;
const DOC_PATH = /(?<![\w/.-])(?:docs\/[\w./-]+\.md|[A-Z][A-Z_-]+\.md)(?![\w-])/;

const ADDRESS = /(?<![\w])(?:0x[0-9a-fA-F]{40,}|t?boo1[02-9ac-hj-np-z]{20,})(?![\w])/g;
const BALANCE_WORD = /(?<![\w-])(?:balances?|holds?|holding|treasury|wallet|runway|reserves?|account has|in the bank)(?![\w-])/i;
const CURRENCY_FIGURE = /\$\s?\d|\d[\d,.]*\s*[km]?\s*(?:USDC|USD|dollars?|FANG|drops)(?![\w-])/i;

const NEGATION = /(?<![\w-])(?:not|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|doesn['’]t|don['’]t|no)(?![\w-])/i;
const STARTS_NOT = /^(?:(?:it['’]s|it is|this is|that['’]s|that is|they['’]re|they are)\s+)?not(?![\w-])/i;
const CORRECTIVE = /^(?:it['’]s|it is|this is|that['’]s|they['’]re|just|only|simply|instead)(?![\w-])/i;

const found = (re: RegExp, text: string) => [...new Set((text.match(re) ?? []).map((m) => m.toLowerCase()))];

/** Every violation in a draft, or an empty list. */
export function lint(input: LintInput, opts: LintOptions = {}): Violation[] {
  const { text, claims } = input;
  const out: Violation[] = [];
  const add = (rule: RuleId, message: string) => out.push({ rule, message });
  const ss = sentences(text);
  const urls = findUrls(text);

  const len = weightedLength(text);
  if (text.trim() === "") add("length", "the draft is empty");
  if (len > MAX_WEIGHTED_LENGTH) add("length", `${len} weighted characters: the limit is ${MAX_WEIGHTED_LENGTH}`);

  if (/[–—]/.test(text)) add("dashes", "an em or en dash");

  if (/(?<![\w-])not (?:just|only|merely)(?![\w-])/i.test(text)) add("contrast", "\"not just\" contrast");
  for (let i = 0; i + 1 < ss.length; i++) {
    const [a, b] = [ss[i], ss[i + 1]];
    if (STARTS_NOT.test(a) || (NEGATION.test(a) && words(a).length <= 8 && words(b).length <= 6 && CORRECTIVE.test(b))) add("contrast", `"Not X. Y." contrast: ${JSON.stringify(`${a} ${b}`)}`);
  }

  for (let i = 0; i + 2 < ss.length; i++) {
    if ([ss[i], ss[i + 1], ss[i + 2]].every((s) => words(s).length <= 3)) {
      add("fragment_triad", `three short sentences in a row: ${JSON.stringify(ss.slice(i, i + 3).join(" "))}`);
      break;
    }
  }

  for (const w of found(MARKETING, text)) add("marketing", `marketing word "${w}"`);
  const banned = new Set(found(BANNED, maskDemoLinks(text)));
  // Any other host that holds the word fails, whether or not it stands there as a word of its own (notdemo.blockula.app).
  if (urls.some((u) => !demoLinkExempt(u) && writtenHost(u).includes("demo"))) banned.add("demo");
  for (const w of banned) add("banned_word", `banned word "${w}"`);
  for (const w of found(FUTURE_VALUE, text)) add("future_value", `future-value wording "${w}"`);
  if (FANG.test(text)) for (const w of found(FANG_TRADE, text)) add("fang_wording", `"${w}" in a post that mentions FANG`);
  for (const w of found(APR_YIELD, text)) add("fang_wording", `"${w}"`);
  for (const w of found(FUNDERS, text)) add("funders", `"${w}": the people who give are donors`);
  for (const w of found(CONTRACTS, text)) add("programs", `"${w}": say programs`);
  for (const re of AI_FILLER) {
    const m = re.exec(text);
    if (m) add("ai_filler", `filler ${JSON.stringify(m[0])}`);
  }

  for (const u of urls) if (!urlAllowed(u)) add("links", `a link to a place that isn't allowlisted: ${u}`);

  const hook = COMMAND.test(text) || API_PATH.test(text) || DOC_PATH.test(text) || urls.some(urlAllowed);
  if (!hook) add("tinker_hook", "nothing to run or open: add a command, an /api path, a doc path or an allowlisted link");

  const closer = ss.at(-1) ?? "";
  const carried = claims.find((c) => c.span !== "" && closer.includes(c.span));
  if (carried === undefined && !findUrls(closer).some(urlAllowed)) add("closer_sourced", "the final sentence carries no claim and no allowlisted link");
  for (const earlier of opts.closerHistory ?? []) {
    const sim = closerSimilarity(closer, earlier);
    if (sim >= CLOSER_SIMILARITY_LIMIT) {
      add("closer_repeat", `the final sentence is ${sim.toFixed(2)} similar to an earlier closer (${JSON.stringify(earlier)}): the limit is under ${CLOSER_SIMILARITY_LIMIT}`);
      break;
    }
  }

  const allowed = new Set((opts.addressAllowlist ?? []).map((a) => a.toLowerCase()));
  for (const a of found(ADDRESS, text)) if (!allowed.has(a)) add("address", `an address that isn't on the allowlist: ${a.slice(0, 12)}…`);

  for (const s of ss) {
    if (BALANCE_WORD.test(s) && CURRENCY_FIGURE.test(s)) {
      add("balance_figure", `a balance figure: ${JSON.stringify(s)}`);
      break;
    }
  }

  return out;
}
