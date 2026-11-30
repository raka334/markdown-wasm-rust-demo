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
 * typed spaces visible then becomes a plain space.
 */
export function toMarkdown(html, { bytes = false, editor = false } = {}) {
  const out = call(html, (p, n) => wasm.toMarkdownUTF8(p, n, editor ? 1 : 0, outPtr));
  return bytes ? out.slice() : dec.decode(out);
}
