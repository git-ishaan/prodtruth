/** A symbol index of the current code: functions and methods with their line ranges, per file. */

export interface Symbol {
  file: string;
  /** Bare name: "charge". */
  name: string;
  /** With its class or receiver when there is one: "BillingService.charge". */
  qualified: string;
  /** 1-based, inclusive. */
  start: number;
  end: number;
}

export type Lang = "js" | "py" | "go" | "rs" | "java";

export function langOf(path: string): Lang | undefined {
  const ext = path.split(".").pop()?.toLowerCase();
  if (!ext) return undefined;
  if (["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"].includes(ext)) return "js";
  if (ext === "py") return "py";
  if (ext === "go") return "go";
  if (ext === "rs") return "rs";
  if (["java", "kt", "kts", "scala"].includes(ext)) return "java";
  return undefined;
}

function skipQuote(src: string, i: number): number {
  const q = src[i];
  for (i++; i < src.length && src[i] !== q && src[i] !== "\n"; i++) if (src[i] === "\\") i++;
  return i + 1;
}

/** Index just past a JS template literal starting at `i`, following `${…}` expressions and nested templates. */
function skipTemplate(src: string, i: number): number {
  for (i++; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "`") return i + 1;
    else if (src[i] === "$" && src[i + 1] === "{") i = skipExpr(src, i + 2) - 1;
  }
  return i;
}

function skipExpr(src: string, i: number): number {
  let depth = 1;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "'" || c === '"') i = skipQuote(src, i);
    else if (c === "`") i = skipTemplate(src, i);
    else if (c === "/" && src[i + 1] === "/") while (i < src.length && src[i] !== "\n") i++;
    else if (c === "/" && src[i + 1] === "*") i = src.indexOf("*/", i + 2) < 0 ? src.length : src.indexOf("*/", i + 2) + 2;
    else {
      if (c === "{") depth++;
      else if (c === "}" && --depth === 0) return i + 1;
      i++;
    }
  }
  return i;
}

/** Strips string and comment contents so braces inside them don't count. Keeps line structure. */
function codeOnly(src: string, lang: Lang): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    const two = src.slice(i, i + 2);
    if (lang !== "py" && two === "//") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (lang === "py" && c === "#") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (lang !== "py" && two === "/*") {
      out += "  ";
      i += 2;
      while (i < n && src.slice(i, i + 2) !== "*/") out += src[i] === "\n" ? "\n" : " ", i++;
      out += "  ";
      i += 2;
      continue;
    }
    if (c === "`" && lang === "js") {
      const j = skipTemplate(src, i);
      out += `\`${src.slice(i + 1, j - 1).replace(/[^\n]/g, " ")}\``;
      i = j;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      // Rust lifetimes ('a) and chars look like quotes; treat a quote followed by an identifier and no closing quote as code.
      if (lang === "rs" && c === "'" && /^'[A-Za-z_]\w*[^'\w]/.test(src.slice(i, i + 40)) && src[i + 2] !== "'") {
        out += c;
        i++;
        continue;
      }
      // String contents become spaces: braces inside them don't count, and the layout (indentation) survives.
      const triple = lang === "py" && src.slice(i, i + 3) === c.repeat(3);
      const end = triple ? c.repeat(3) : c;
      out += end;
      i += end.length;
      // Ordinary quotes can't span lines; stopping at the newline limits the damage of a quote inside a regex literal.
      while (i < n && src.slice(i, i + end.length) !== end && (triple || c === "`" || src[i] !== "\n")) {
        if (src[i] === "\\" && src[i + 1] !== "\n") (out += " "), i++;
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (src[i] === "\n" && !triple && c !== "`") continue;
      out += end;
      i += end.length;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** End line (1-based) of a brace block that opens on or after `startIdx` (0-based line). */
function braceEnd(lines: string[], startIdx: number): number {
  // The body opens with the "{" that ends the signature; braces before it belong to types ("): { a: T } {").
  for (let i = startIdx; i < Math.min(lines.length, startIdx + 12); i++) {
    if (/\{\s*$/.test(lines[i]!)) return countFrom(lines, i, lines[i]!.lastIndexOf("{"));
    if (/[;}]\s*$/.test(lines[i]!)) break;
  }
  return countFrom(lines, startIdx, 0);
}

function countFrom(lines: string[], startIdx: number, col: number): number {
  let depth = 0;
  let opened = false;
  for (let i = startIdx; i < lines.length; i++) {
    for (const ch of i === startIdx ? lines[i]!.slice(col) : lines[i]!) {
      if (ch === "{") (depth++, (opened = true));
      else if (ch === "}") depth--;
      if (opened && depth === 0) return i + 1;
    }
    // An arrow function or declaration without a block ends at its statement.
    if (!opened && /;\s*$/.test(lines[i]!) && i >= startIdx) return i + 1;
    if (!opened && i - startIdx > 5) return startIdx + 1;
  }
  return lines.length;
}

function indentEnd(lines: string[], startIdx: number): number {
  const indent = lines[startIdx]!.match(/^\s*/)![0].length;
  // A signature can span lines and close at the def's own indentation ("    ) -> int:"); the body starts after it.
  let sigEnd = startIdx;
  let depth = 0;
  for (let i = startIdx; i < lines.length; i++) {
    for (const ch of lines[i]!) depth += ch === "(" || ch === "[" ? 1 : ch === ")" || ch === "]" ? -1 : 0;
    sigEnd = i;
    if (depth <= 0 && /:\s*$/.test(lines[i]!)) break;
    // A one-line definition ("def f(x) -> int: ...", an @overload stub) has no indented body.
    if (depth <= 0 && /:\s*\S/.test(lines[i]!.slice(lines[i]!.lastIndexOf(")") + 1))) return i + 1;
  }
  let last = sigEnd;
  for (let i = sigEnd + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.trim()) continue;
    if (l.match(/^\s*/)![0].length <= indent) break;
    last = i;
  }
  return last + 1;
}

const JS_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "with", "else", "do", "try", "constructor_", "super", "import", "typeof", "new", "await", "yield", "delete", "void"]);

/** Functions and methods in one file. Patterns, not a parser: good enough to name the function around a line. */
export function extractSymbols(file: string, src: string): Symbol[] {
  const lang = langOf(file);
  if (!lang) return [];
  const raw = src.split(/\r?\n/);
  const lines = codeOnly(src, lang).split("\n");
  const out: Symbol[] = [];
  const scopes: { name: string; end: number; indent: number }[] = [];
  const indentOf = (l: string) => l.replace(/\t/g, "    ").match(/^ */)![0].length;
  // Class members sit one level inside the class; deeper lines are inside a method body.
  const memberLevel = (l: string) => {
    const s = scopes.at(-1);
    return s !== undefined && indentOf(l) > s.indent && indentOf(l) <= s.indent + 4;
  };
  const add = (name: string, owner: string | undefined, i: number, end: number) => out.push({ file, name, qualified: owner ? `${owner}.${name}` : name, start: i + 1, end });
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    while (scopes.length && scopes.at(-1)!.end < i + 1) scopes.pop();
    const owner = scopes.at(-1)?.name;
    let m: RegExpExecArray | null;
    if (lang === "js") {
      if ((m = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(l))) {
        scopes.push({ name: m[1]!, end: braceEnd(lines, i), indent: indentOf(l) });
        continue;
      }
      if ((m = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/.exec(l))) add(m[1]!, undefined, i, braceEnd(lines, i));
      else if ((m = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+)?=>)/.exec(l))) add(m[1]!, undefined, i, braceEnd(lines, i));
      // A class member line "name(…" ending in "{" (body), or "(" / "," (parameters continue on the next lines).
      else if (owner && memberLevel(l) && (m = /^\s*(?:(?:public|private|protected|static|async|override|readonly|get|set|declare)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(.*[{(,]\s*$/.exec(l)) && !JS_KEYWORDS.has(m[1]!)) add(m[1]!, owner, i, braceEnd(lines, i));
      else if (owner && memberLevel(l) && (m = /^\s*(?:(?:public|private|protected|static|readonly)\s+)*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(l))) add(m[1]!, owner, i, braceEnd(lines, i));
    } else if (lang === "py") {
      if ((m = /^(\s*)class\s+([A-Za-z_]\w*)/.exec(l))) {
        scopes.push({ name: m[2]!, end: indentEnd(lines, i), indent: indentOf(l) });
        continue;
      }
      if ((m = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(l))) {
        // Only methods directly inside a class get its name; nested functions keep their own.
        add(m[2]!, memberLevel(l) ? scopes.at(-1)!.name : undefined, i, indentEnd(lines, i));
      }
    } else if (lang === "go") {
      if ((m = /^func\s+(?:\(\s*(?:\w+\s+)?\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*)?([A-Za-z_]\w*)\s*[[(]/.exec(l))) add(m[2]!, m[1], i, braceEnd(lines, i));
    } else if (lang === "rs") {
      if ((m = /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>, ]+?\s+for\s+)?([A-Za-z_]\w*)/.exec(l)) || (m = /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/.exec(l))) {
        scopes.push({ name: m[1]!, end: braceEnd(lines, i), indent: indentOf(l) });
        continue;
      }
      if ((m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/.exec(l))) add(m[1]!, owner, i, braceEnd(lines, i));
    } else if (lang === "java") {
      if ((m = /^\s*(?:(?:public|private|protected|static|final|abstract|sealed|data|open|internal)\s+)*(?:class|interface|enum|object|record)\s+([A-Za-z_]\w*)/.exec(l))) {
        scopes.push({ name: m[1]!, end: braceEnd(lines, i), indent: indentOf(l) });
        continue;
      }
      if (owner && memberLevel(l) && (m = /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|override|suspend|open|internal)\s+)*(?:fun\s+|<[^>]+>\s+)?(?:[\w<>[\],.? ]+\s+)?([A-Za-z_]\w*)\s*\([^;]*$/.exec(l)) && !["if", "for", "while", "switch", "catch", "return", "new", "else", "synchronized"].includes(m[1]!)) add(m[1]!, owner, i, braceEnd(lines, i));
    }
  }
  return out;
}

/** The innermost symbol containing a line. */
export function symbolAt(symbols: Symbol[], line: number): Symbol | undefined {
  return symbols.filter((s) => s.start <= line && line <= s.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0];
}
