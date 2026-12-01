// Markdown <-> HTML through a Rust (pulldown-cmark) wasm. Call `init()` once, then `parse` and
// `toMarkdown` run synchronously.

export const ParseFlags = Object.freeze({
  COLLAPSE_WHITESPACE: 0x0001,
  PERMISSIVE_ATX_HEADERS: 0x0002,
  PERMISSIVE_URL_AUTO_LINKS: 0x0004,
  TABLES: 0x0100,
  STRIKETHROUGH: 0x0200,
  TASK_LISTS: 0x0800,
  DEFAULT: 0x0b07,
});

const enc = new TextEncoder();
const dec = new TextDecoder();
let wasm = null;
let outPtr = 0;
let pending = null;

/** Loads the wasm. `source` defaults to the `markdown.wasm` next to this file. */
export function init(source) {
  return (pending ??= load(source).then((x) => {
    wasm = x;
    wasm._initialize?.();
    outPtr = wasm.malloc(4);
  }, (err) => {
    pending = null;
    throw err;
  }));
}

async function load(source = new URL("./markdown.wasm", import.meta.url)) {
  if (source instanceof WebAssembly.Module) return (await WebAssembly.instantiate(source, {})).exports;
  if (typeof source === "string") source = new URL(source, import.meta.url);
  if (source instanceof URL) {
    source = source.protocol === "file:"
      ? await (await import("node:fs/promises")).readFile(source)
      : await fetch(source);
  }
  if (source instanceof Response) {
    if (!source.ok) throw new Error(`markdown.wasm: HTTP ${source.status}`);
    return (await WebAssembly.instantiateStreaming(source, {}).catch(async () =>
      WebAssembly.instantiate(await source.clone().arrayBuffer(), {}))).instance.exports;
  }
  return (await WebAssembly.instantiate(source, {})).instance.exports;
}

function call(input, run) {
  if (!wasm) throw new Error("@rapidin/markdown-wasm: call `await init()` first");
  const bytes = typeof input === "string" ? enc.encode(input) : input;
  const p = wasm.malloc(bytes.length || 1);
  new Uint8Array(wasm.memory.buffer, p, bytes.length).set(bytes);
  const n = run(p, bytes.length);
  wasm.free(p);
  // Memory may have grown during the call, so take fresh views.
  const at = new Uint32Array(wasm.memory.buffer, outPtr, 1)[0];
  if (at === 0) throw new Error("@rapidin/markdown-wasm: input is not valid UTF-8");
  return new Uint8Array(wasm.memory.buffer, at, n);
}

/** Markdown to HTML. With `bytes: true` the result is a Uint8Array copy. */
export function parse(markdown, { parseFlags = ParseFlags.DEFAULT, bytes = false } = {}) {
  const out = call(markdown, (p, n) => wasm.parseUTF8(p, n, parseFlags, 1, outPtr, 0));
  return bytes ? out.slice() : dec.decode(out);
}

/**
 * HTML (as `parse` writes it, or as a contenteditable edits it) back to Markdown.
 * Pass `editor: true` for a browser's `innerHTML`: the `&nbsp;` a browser inserts to keep
 * typed spaces visible then becomes a plain space, and its `<br>`s become hard breaks.
 */
export function toMarkdown(html, { bytes = false, editor = false } = {}) {
  if (editor) html = editorHTML(html);
  const out = call(html, (p, n) => wasm.toMarkdownUTF8(p, n, 0, outPtr));
  return bytes ? out.slice() : dec.decode(out);
}

const BLOCK = new Set("address article aside blockquote dd details div dl dt figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tbody td tfoot th thead tr ul".split(" "));
// Blocks that hold one run of text: two `<br>`s in a row stay two hard breaks there.
const LINES = new Set("dd dt h1 h2 h3 h4 h5 h6 li p td th".split(" "));
const VERBATIM = new Set(["pre", "script", "style", "textarea"]);
const NBSP = "\u00a0|&nbsp;|&NonBreakingSpace;|&#0*160;|&#[xX]0*[aA]0;";
const NBSP_ANY = new RegExp(NBSP, "g");
const SPACE_BEFORE = new RegExp(`(?:\\s|${NBSP})$`);
const SPACE_AFTER = new RegExp(`^(?:\\s|${NBSP})`);
const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)(?:"[^"]*"|'[^']*'|[^'">])*>|[^<]+|</g;

/**
 * A browser writes a non-breaking space wherever a plain one would collapse: at the edge of
 * a text run and next to another space. Those become plain spaces. One between two words
 * stays `&nbsp;`.
 */
function editorSpaces(s) {
  return s.replace(NBSP_ANY, (m, at) => {
    const before = s.slice(0, at), after = s.slice(at + m.length);
    return !before || !after || SPACE_BEFORE.test(before) || SPACE_AFTER.test(after) ? " " : "&nbsp;";
  });
}

/**
 * Clean up a browser's `innerHTML` before conversion: its non-breaking spaces (see
 * `editorSpaces`) and its `<br>`s. A browser writes `<br>` for Shift+Enter,
 * for an empty line, and at the end of a block to keep it open. Between text a `<br>`
 * becomes the `<br>` + newline that `parse` writes, which reads back as a hard break. Two
 * or more in a row outside a paragraph end the paragraph. At the edge of a block they go.
 */
function editorHTML(html) {
  const out = [];
  let run = []; // tokens since the last block tag: [text, kind], kind "br", "ws" or "text"
  const stack = [];
  let verbatim = 0;
  const flush = () => {
    const ink = run.map((t, i) => (t[1] === "text" ? i : -1)).filter((i) => i >= 0);
    const first = ink.length ? ink[0] : run.length;
    const last = ink.length ? ink[ink.length - 1] : -1;
    const lines = stack.some((n) => LINES.has(n));
    for (let i = 0; i < run.length; i++) {
      const [s, kind] = run[i];
      if (kind !== "br") out.push(s);
      else if (i > first && i < last) {
        let j = i;
        while (j < last && run[j][1] !== "text") j++;
        const brs = run.slice(i, j).filter((t) => t[1] === "br").length;
        if (brs > 1 && !lines) {
          out.push("<div></div>");
          i = j - 1;
        } else out.push("<br>\n");
      }
    }
    run = [];
  };
  for (const m of html.matchAll(TOKEN)) {
    const [s, close, tag] = m;
    const name = tag?.toLowerCase();
    if (verbatim || !name) {
      if (verbatim) out.push(s);
      else if (s.startsWith("<")) run.push([s, "text"]);
      else {
        const t = editorSpaces(s);
        run.push([t, /^\s*$/.test(t) ? "ws" : "text"]);
      }
      if (verbatim && name && VERBATIM.has(name)) verbatim += close ? -1 : 1;
      continue;
    }
    if (VERBATIM.has(name) && !close) {
      flush();
      out.push(s);
      verbatim = 1;
    } else if (name === "br") {
      run.push([s, "br"]);
    } else if (BLOCK.has(name)) {
      flush();
      out.push(s);
      if (close) stack.lastIndexOf(name) >= 0 && stack.splice(stack.lastIndexOf(name));
      else if (name !== "hr") stack.push(name);
    } else {
      run.push([s, close ? "ws" : "text"]);
    }
  }
  flush();
  return out.join("");
}
