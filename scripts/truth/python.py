# Ground truth for Python: every function and method, with its qualified name and line range (from ast).
import ast, json, sys, subprocess, os
root = sys.argv[1]
files = subprocess.run(["git", "-C", root, "ls-files", "*.py"], capture_output=True, text=True).stdout.split()
for f in files:
    try:
        tree = ast.parse(open(os.path.join(root, f), encoding="utf8").read())
    except Exception:
        continue
    def walk(node, owner, inside_fn):
        for ch in ast.iter_child_nodes(node):
            if isinstance(ch, ast.ClassDef):
                walk(ch, ch.name, False)
            elif isinstance(ch, (ast.FunctionDef, ast.AsyncFunctionDef)):
                print(json.dumps({"file": f, "name": ch.name, "owner": owner if not inside_fn else None, "start": ch.lineno, "end": ch.end_lineno, "nested": inside_fn}))
                walk(ch, None, True)
    walk(tree, None, False)
