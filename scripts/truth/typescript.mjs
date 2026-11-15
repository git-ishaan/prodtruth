// Ground truth for TypeScript: functions, methods and arrow-function constants (from @babel/parser).
// Needs @babel/parser (npm i --no-save @babel/parser); it is not a prodtruth dependency.
import { parse } from "@babel/parser";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const root = process.argv[2];
const files = execFileSync("git", ["-C", root, "ls-files", "src/*.ts", "src/**/*.ts"], { encoding: "utf8" }).split("\n").filter((f) => f && !f.endsWith(".d.ts"));
for (const f of files) {
  const ast = parse(readFileSync(join(root, f), "utf8"), { sourceType: "module", plugins: ["typescript"] });
  const visit = (node, owner, inFn) => {
    if (!node || typeof node.type !== "string") return;
    const emit = (name, own) => console.log(JSON.stringify({ file: f, name, owner: own ?? null, start: node.loc.start.line, end: node.loc.end.line, nested: inFn }));
    let enterFn = false;
    if (node.type === "FunctionDeclaration" && node.id) emit(node.id.name), (enterFn = true);
    if (node.type === "ClassMethod" && node.key?.name && node.kind !== "constructor") emit(node.key.name, owner), (enterFn = true);
    if (node.type === "VariableDeclarator" && node.id?.name && /ArrowFunctionExpression|FunctionExpression/.test(node.init?.type ?? "") && !inFn) {
      console.log(JSON.stringify({ file: f, name: node.id.name, owner: null, start: node.loc.start.line, end: node.init.loc.end.line, nested: false }));
      enterFn = true;
    }
    const nextOwner = node.type === "ClassDeclaration" && node.id ? node.id.name : owner;
    for (const [k, v] of Object.entries(node)) {
      if (k === "loc" || k === "start" || k === "end") continue;
      if (Array.isArray(v)) v.forEach((c) => visit(c, nextOwner, inFn || enterFn));
      else if (v && typeof v === "object") visit(v, nextOwner, inFn || enterFn);
    }
  };
  visit(ast.program, null, false);
}
