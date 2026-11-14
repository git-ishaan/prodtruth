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
      i += 2;
      while (i < n && src.slice(i, i + 2) !== "*/") out += src[i] === "\n" ? "\n" : "", i++;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      // Rust lifetimes ('a) and chars look like quotes; treat a quote followed by an identifier and no closing quote as code.
      if (lang === "rs" && c === "'" && /^'[A-Za-z_]\w*[^'\w]/.test(src.slice(i, i + 40)) && src[i + 2] !== "'") {
        out += c;
        i++;
        continue;
      }
      const triple = lang === "py" && src.slice(i, i + 3) === c.repeat(3);
      const end = triple ? c.repeat(3) : c;
      out += c;
      i += triple ? 3 : 1;
      while (i < n && src.slice(i, i + end.length) !== end) {
        if (src[i] === "\\") i++;
        if (src[i] === "\n") out += "\n";
        else if (c === "`" && src.slice(i, i + 2) === "${") out += ""; // template expressions are rare in signatures; ignore
        i++;
      }
      out += c;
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
  let depth = 0;
  let opened = false;
  for (let i = startIdx; i < lines.length; i++) {
    for (const ch of lines[i]!) {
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
  let last = startIdx;
  for (let i = startIdx + 1; i < lines.length; i++) {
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
      else if (owner && memberLevel(l) && (m = /^\s*(?:(?:public|private|protected|static|async|override|readonly|get|set|declare)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)?\s*(?::\s*[^{;]+)?\{?\s*$/.exec(l)) && !JS_KEYWORDS.has(m[1]!)) add(m[1]!, owner, i, braceEnd(lines, i));
      else if (owner && memberLevel(l) && (m = /^\s*(?:(?:public|private|protected|static|readonly)\s+)*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(l))) add(m[1]!, owner, i, braceEnd(lines, i));
    } else if (lang === "py") {
      if ((m = /^(\s*)class\s+([A-Za-z_]\w*)/.exec(l))) {
        scopes.push({ name: m[2]!, end: indentEnd(raw, i), indent: indentOf(l) });
        continue;
      }
      if ((m = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(l))) {
        // Only methods directly inside a class get its name; nested functions keep their own.
        add(m[2]!, memberLevel(l) ? scopes.at(-1)!.name : undefined, i, indentEnd(raw, i));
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
