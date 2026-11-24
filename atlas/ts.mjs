// TypeScript compiler-API helpers shared by extractors (ported from the core-flows spike).
// All helpers take the loaded `ts` module explicitly; `createHelpers(ts)` binds it (exposed as ctx.h).
//
// CONTRACT (used by extractors):
//   const h = ctx.h  // or createHelpers(ts)
//   h.parseFile(file, text?)            -> {file, text, sf}
//   h.parsed(file)                      -> Parsed {file, text, sf, line(node), consts:Map<string,string>, exportsMap:Map<string,Node>, exportedNames:Set}
//   h.walk(node, enter, leave?)         -> DFS; enter(n) === false skips children
//   h.unwrapCallee(call)                -> expression with `(0, x.fn)` / parentheses removed
//   h.calleeName(call)                  -> 'createWorkflow' for createWorkflow(), x.createWorkflow(), (0, x.createWorkflow)()
//   h.exportNameOf(node)                -> 'X' for `exports.X = node` | `const X = node` | `export const X = node`, else null
//   h.resolveString(expr, consts)       -> string | null  (literal, identifier/`exports.X`/`a.X` via consts, `{name:...}`, a + b)
//   h.prop(obj, name)                   -> initializer node of object-literal property `name` (or null)
//   h.literal(node, consts?)            -> JSON-able static value (strings, numbers, booleans, null, arrays, objects) or undefined
//   h.enumObjects(file)                 -> {EnumName: {KEY: 'value'}} for `exports.X = {K:'v'}` and TS-enum emits
//   h.text(node)                        -> source text of node
// plus plain exports: walkFiles(dir, pred), lineOf(sf, node)
import fs from 'node:fs';
import path from 'node:path';

export function walkFiles(dir, pred = () => true, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walkFiles(p, pred, out); } else if (pred(p, e.name)) out.push(p);
  }
  return out;
}

export function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

export function createHelpers(ts) {
  const K = ts.SyntaxKind;
  const cache = new Map();

  function parseFile(file, text) {
    const src = text ?? fs.readFileSync(file, 'utf8');
    const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.tsx?$/.test(file) || /\.mts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
    return { file, text: src, sf };
  }

  const text = (n) => n.getText();
  const isStr = (n) => !!n && ts.isStringLiteralLike(n);

  function unwrapParens(e) {
    while (e && (ts.isParenthesizedExpression(e) || ts.isNonNullExpression?.(e) || ts.isAsExpression?.(e) || ts.isSatisfiesExpression?.(e))) e = e.expression;
    return e;
  }

  function unwrapCallee(call) {
    let e = unwrapParens(call.expression);
    // (0, x.fn)  => comma expression, keep right side
    while (e && ts.isBinaryExpression(e) && e.operatorToken.kind === K.CommaToken) e = unwrapParens(e.right);
    return e;
  }

  function calleeName(call) {
    const e = unwrapCallee(call);
    if (ts.isPropertyAccessExpression(e)) return e.name.text;
    if (ts.isIdentifier(e)) return e.text;
    return null;
  }

  const isExportsAccess = (l) => ts.isPropertyAccessExpression(l) && ts.isIdentifier(l.expression) && (l.expression.text === 'exports');

  function propName(p) {
    if (!p.name) return null;
    if (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name) || ts.isNumericLiteral(p.name)) return p.name.text;
    return null;
  }

  function prop(obj, name) {
    if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
    for (const p of obj.properties) {
      if (propName(p) !== name) continue;
      if (ts.isPropertyAssignment(p)) return p.initializer;
      if (ts.isShorthandPropertyAssignment(p)) return p.name;
    }
    return null;
  }

  function buildConsts(sf) {
    const consts = new Map();
    walk(sf, (n) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken && isStr(n.right) && ts.isPropertyAccessExpression(n.left)) consts.set(n.left.name.text, n.right.text);
      if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name)) {
        const init = unwrapParens(n.initializer);
        if (isStr(init)) consts.set(n.name.text, init.text);
      }
    });
    return consts;
  }

  function buildExports(sf) {
    const map = new Map();
    const names = new Set();
    walk(sf, (n) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken && isExportsAccess(n.left)) {
        names.add(n.left.name.text);
        let r = n.right;
        // exports.A = exports.B = expr  -> both point at expr
        while (ts.isBinaryExpression(r) && r.operatorToken.kind === K.EqualsToken && isExportsAccess(r.left)) { names.add(r.left.name.text); if (!ts.isVoidExpression(r.right) && !(ts.isBinaryExpression(r.right) && r.right.operatorToken.kind === K.EqualsToken)) map.set(r.left.name.text, r.right); r = r.right; }
        if (!ts.isVoidExpression(r)) map.set(n.left.name.text, r);
      }
      if (ts.isVariableStatement(n) && n.modifiers?.some((m) => m.kind === K.ExportKeyword)) {
        for (const d of n.declarationList.declarations) if (ts.isIdentifier(d.name)) { names.add(d.name.text); if (d.initializer) map.set(d.name.text, d.initializer); }
      }
    });
    return { map, names };
  }

  function parsed(file) {
    let p = cache.get(file);
    if (!p) {
      p = parseFile(file);
      const sf = p.sf;
      p.line = (node) => lineOf(sf, node);
      let consts, ex;
      Object.defineProperties(p, {
        consts: { get: () => (consts ??= buildConsts(sf)) },
        exportsMap: { get: () => (ex ??= buildExports(sf)).map },
        exportedNames: { get: () => (ex ??= buildExports(sf)).names },
      });
      cache.set(file, p);
    }
    return p;
  }

  function walk(node, enter, leave) {
    const visit = (n) => {
      if (enter(n) === false) return;
      ts.forEachChild(n, visit);
      if (leave) leave(n);
    };
    visit(node);
  }

  function exportNameOf(node) {
    let p = node.parent;
    while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression?.(p) || ts.isSatisfiesExpression?.(p))) p = p.parent;
    if (!p) return null;
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === K.EqualsToken) {
      if (isExportsAccess(p.left)) return p.left.name.text;
      if (ts.isIdentifier(p.left)) return p.left.text;
    }
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
    if (ts.isExportAssignment(p)) return 'default';
    return null;
  }

  function resolveString(expr, consts = new Map()) {
    expr = unwrapParens(expr);
    if (!expr) return null;
    if (isStr(expr)) return expr.text;
    if (ts.isTemplateExpression(expr)) return null;
    if (ts.isPropertyAccessExpression(expr)) return consts.get(expr.name.text) ?? null;
    if (ts.isIdentifier(expr)) return consts.get(expr.text) ?? null;
    if (ts.isObjectLiteralExpression(expr)) { const n = prop(expr, 'name'); return n ? resolveString(n, consts) : null; }
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === K.PlusToken) {
      const a = resolveString(expr.left, consts), b = resolveString(expr.right, consts);
      return a != null && b != null ? a + b : null;
    }
    return null;
  }

  function literal(node, consts) {
    node = unwrapParens(node);
    if (!node) return undefined;
    if (isStr(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (node.kind === K.TrueKeyword) return true;
    if (node.kind === K.FalseKeyword) return false;
    if (node.kind === K.NullKeyword) return null;
    if (ts.isPrefixUnaryExpression(node) && node.operator === K.MinusToken && ts.isNumericLiteral(node.operand)) return -Number(node.operand.text);
    if (ts.isArrayLiteralExpression(node)) {
      const out = [];
      for (const e of node.elements) { const v = literal(e, consts); if (v === undefined) return undefined; out.push(v); }
      return out;
    }
    if (ts.isObjectLiteralExpression(node)) {
      const out = {};
      for (const p of node.properties) {
        const k = propName(p);
        if (k == null) return undefined;
        const v = ts.isPropertyAssignment(p) ? literal(p.initializer, consts) : undefined;
        if (v === undefined) return undefined;
        out[k] = v;
      }
      return out;
    }
    if (consts && ts.isIdentifier(node) && consts.has(node.text)) return consts.get(node.text);
    return undefined;
  }

  function enumObjects(file) {
    const p = parsed(file);
    const out = {};
    walk(p.sf, (n) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken && isExportsAccess(n.left) && ts.isObjectLiteralExpression(n.right)) {
        const m = {};
        for (const pr of n.right.properties) {
          if (ts.isPropertyAssignment(pr) && isStr(pr.initializer) && propName(pr)) m[propName(pr)] = pr.initializer.text;
        }
        out[n.left.name.text] = m;
      }
      // TS enum emit: (function (E) { E["A"] = "a"; })(E || (exports.E = E = {}))
      if (ts.isCallExpression(n) && ts.isParenthesizedExpression(n.expression) && ts.isFunctionExpression(n.expression.expression)) {
        const fn = n.expression.expression;
        const param = fn.parameters[0]?.name;
        if (!param || !ts.isIdentifier(param)) return;
        const m = {};
        for (const st of fn.body.statements) {
          const e = ts.isExpressionStatement(st) ? st.expression : null;
          if (e && ts.isBinaryExpression(e) && e.operatorToken.kind === K.EqualsToken && ts.isElementAccessExpression(e.left) && isStr(e.right) && isStr(e.left.argumentExpression)) m[e.left.argumentExpression.text] = e.right.text;
        }
        if (Object.keys(m).length && !out[param.text]) out[param.text] = m;
      }
    });
    return out;
  }

  return { ts, parseFile, parsed, walk, unwrapCallee, calleeName, exportNameOf, resolveString, prop, propName, literal, enumObjects, text, lineOf, walkFiles };
}
