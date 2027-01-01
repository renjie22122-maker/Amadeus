"""Read one pinned source snapshot from stdin. Never import or execute project files."""
import ast
import hashlib
import io
import json
import keyword
import symtable
import sys
import tokenize
import unicodedata

SCOPES = (
    ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda,
    ast.ListComp, ast.DictComp, ast.SetComp, ast.GeneratorExp,
)
DYNAMIC = {"getattr", "setattr", "delattr", "exec", "eval", "globals", "locals",
           "vars", "__import__", "__all__", "__getattr__", "__getattribute__"}


def report(state, **extra):
    return dict(state=state, **extra)


def analyze(query):
    text = query["source"]
    operation = query["operation"]
    try:
        tree = ast.parse(text, filename="<snapshot>")
        # Also diagnose invalid scope declarations. No bytecode or imports.
        symtable.symtable(text, "<snapshot>", "exec")
    except SyntaxError as exc:
        return report("syntax", line=max(1, exc.lineno or 1),
                      column=max(1, exc.offset or 1), message=exc.msg[:180])
    if operation == "diagnostic":
        return report("clean")

    names = []
    cursor = (query["line"], query["column"] - 1)
    focus = None
    dynamic = False
    for token in tokenize.generate_tokens(io.StringIO(text).readline):
        if token.type != tokenize.NAME:
            continue
        if len(names) >= 30000:
            return report("limit")
        names.append(token)
        if token.string in DYNAMIC:
            dynamic = True
        if token.start <= cursor < token.end:
            focus = token
    if not focus or keyword.iskeyword(focus.string) or len(focus.string) > 128:
        return report("no-symbol")
    word = focus.string
    normalized = unicodedata.normalize("NFKC", word)
    hits = {tok.start: tok for tok in names
            if unicodedata.normalize("NFKC", tok.string) == normalized}
    if len(hits) > 5000:
        return report("limit")
    # AST offsets are UTF-8 bytes. Token positions are Unicode code points.
    # Cache the conversion once per line to avoid repeated scans of long lines.
    locations = {}
    last_line, line, column, offset = 0, "", 0, 0
    for tok in hits.values():
        if tok.start[0] != last_line:
            last_line, line, column, offset = tok.start[0], tok.line, 0, 0
        offset += len(line[column:tok.start[1]].encode("utf-8"))
        column = tok.start[1]
        locations[(last_line, offset)] = tok.start

    roles = {}
    owners = set()
    definitions = set()
    stack = [(tree, tree)]
    visited = 0
    while stack:
        node, owner = stack.pop()
        visited += 1
        if visited > 60000:
            return report("limit")
        if isinstance(node, ast.alias) and node.name == "*":
            dynamic = True
        if isinstance(node, ast.Constant) and node.value == word:
            dynamic = True
        role, key = None, None
        if isinstance(node, ast.Name) and node.id == normalized:
            key = locations.get((node.lineno, node.col_offset))
            role = "assignment" if isinstance(node.ctx, ast.Store) else "reference"
        elif isinstance(node, ast.arg) and node.arg == normalized:
            key = locations.get((node.lineno, node.col_offset))
            role = "parameter"
        elif isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == normalized:
            key = next((p for p in hits if p[0] == node.lineno), None)
            role = "class" if isinstance(node, ast.ClassDef) else "function"
        if role:
            if key is None:
                dynamic = True
            else:
                roles[key] = role
                owners.add(owner)
                if role != "reference":
                    definitions.add(owner)
        child_owner = node if isinstance(node, SCOPES) else owner
        for child in ast.iter_child_nodes(node):
            stack.append((child, child_owner))

    # An attribute, import alias, keyword argument, pattern capture, nonlocal,
    # f-string expression or shadowed binding is not a safe rename target.
    ambiguous = (dynamic or len(definitions) != 1 or len(roles) != len(hits) or
                 any(t.string != word for t in hits.values()) or
                 any(isinstance(owner, (ast.ClassDef, ast.Lambda, ast.ListComp,
                     ast.DictComp, ast.SetComp, ast.GeneratorExp)) for owner in owners)
                 or (tree not in definitions and len(owners) > 1))
    candidates = []
    for key, tok in hits.items():
        role = roles.get(key, "unresolved")
        if operation == "definition" and role in ("reference", "unresolved"):
            continue
        candidates.append(dict(line=key[0], column=key[1] + 1,
                               endColumn=tok.end[1] + 1, kind=role))
    limit = query["limit"]
    result = report("candidates" if ambiguous else "local", symbol=word,
                    kind=roles.get(focus.start, "unresolved"), total=len(candidates),
                    truncated=len(candidates) > limit, locations=candidates[:limit])
    if operation == "rename":
        target = query["newName"]
        if (not target.isidentifier() or keyword.iskeyword(target)
                or getattr(keyword, "issoftkeyword", lambda _: False)(target)
                or target.startswith("__") or unicodedata.normalize("NFKC", target) != target
                or target in DYNAMIC or any(unicodedata.normalize("NFKC", tok.string) == target for tok in names)):
            result["state"] = "invalid-target"
        elif ambiguous or result["truncated"] or word.startswith("__"):
            result["state"] = "unsafe-rename"
        else:
            result["state"] = "preview"
            result["replacement"] = target
    return result


def main():
    raw = sys.stdin.buffer.read(1600001)
    if (len(sys.argv) != 2 or len(raw) > 1600000 or
            hashlib.sha256(raw).hexdigest() != sys.argv[1]):
        return report("invalid")
    try:
        query = json.loads(raw.decode("utf-8"))
        if len(query["source"]) > 256000 or not 1 <= query["limit"] <= 100:
            return report("limit")
        return analyze(query)
    except (RecursionError, MemoryError, OverflowError):
        return report("limit")
    except (KeyError, ValueError, UnicodeError, tokenize.TokenError, TypeError):
        return report("invalid")


if __name__ == "__main__":
    print(json.dumps(main(), ensure_ascii=True, separators=(",", ":")))
