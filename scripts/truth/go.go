// Ground truth for Go: every func and method with its receiver type and line range (from go/parser).
package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func main() {
	root := os.Args[1]
	out, _ := exec.Command("git", "-C", root, "ls-files", "*.go").Output()
	for _, f := range strings.Fields(string(out)) {
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, filepath.Join(root, f), nil, 0)
		if err != nil {
			continue
		}
		for _, d := range file.Decls {
			fn, ok := d.(*ast.FuncDecl)
			if !ok {
				continue
			}
			owner := ""
			if fn.Recv != nil && len(fn.Recv.List) > 0 {
				t := fn.Recv.List[0].Type
				if s, ok := t.(*ast.StarExpr); ok {
					t = s.X
				}
				if ix, ok := t.(*ast.IndexExpr); ok {
					t = ix.X
				}
				if id, ok := t.(*ast.Ident); ok {
					owner = id.Name
				}
			}
			b, _ := json.Marshal(map[string]any{"file": f, "name": fn.Name.Name, "owner": owner, "start": fset.Position(fn.Pos()).Line, "end": fset.Position(fn.End()).Line, "pkg": file.Name.Name})
			fmt.Println(string(b))
		}
	}
}
