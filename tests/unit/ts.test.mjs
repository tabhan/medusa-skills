import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHelpers, walkFiles } from '../../atlas/ts.mjs';
import { loadTs, AtlasError } from '../../atlas/common.mjs';
import { tryTs, tmpdir, write } from './_atlas-helpers.mjs';

const ts = tryTs();
const skip = ts ? false : 'typescript not installed';

const DIST = `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createProductsWorkflow = exports.createProductsWorkflowId = void 0;
const workflows_sdk_1 = require("@medusajs/framework/workflows-sdk");
exports.createProductsWorkflowId = "create-products";
exports.createProductsWorkflow = (0, workflows_sdk_1.createWorkflow)(exports.createProductsWorkflowId, (input) => {
  const hook = (0, workflows_sdk_1.createHook)("productsCreated", { x: 1 });
  (0, core_1.emitEventStep)({ eventName: utils_1.ProductWorkflowEvents.CREATED, data: {} });
  return new workflows_sdk_1.WorkflowResponse(1, { hooks: [hook] });
});
`;

test('calleeName unwraps (0, x.fn)(), x.fn() and fn()', { skip }, () => {
  const h = createHelpers(ts);
  const p = h.parseFile('a.js', 'a((0, m.createWorkflow)("x")); m.createStep("y"); createHook("z");');
  const names = [];
  h.walk(p.sf, (n) => { if (ts.isCallExpression(n)) { const c = h.calleeName(n); if (c && /^create/.test(c)) names.push(c); } });
  assert.deepEqual(names, ['createWorkflow', 'createStep', 'createHook']);
});

test('parsed(): const map, exports map (void chain skipped), exportNameOf, resolveString', { skip }, () => {
  const dir = tmpdir();
  const f = path.join(dir, 'create-products.js');
  write(f, DIST);
  const h = createHelpers(ts);
  const p = h.parsed(f);
  assert.equal(h.parsed(f), p, 'parse is cached');
  assert.equal(p.consts.get('createProductsWorkflowId'), 'create-products');
  assert.ok(p.exportsMap.has('createProductsWorkflow'));
  assert.ok(p.exportedNames.has('createProductsWorkflowId'));
  let call;
  h.walk(p.sf, (n) => { if (ts.isCallExpression(n) && h.calleeName(n) === 'createWorkflow') call = n; });
  assert.equal(h.exportNameOf(call), 'createProductsWorkflow');
  assert.equal(h.resolveString(call.arguments[0], p.consts), 'create-products');
  assert.equal(p.line(call), 6);
  assert.ok(!p.exportsMap.has('createProductsWorkflowId') || ts.isStringLiteral(p.exportsMap.get('createProductsWorkflowId')));
});

test('resolveString handles literals, ids, {name}, concatenation; null otherwise', { skip }, () => {
  const h = createHelpers(ts);
  const p = h.parseFile('a.ts', 'const A = "a"; f("lit", A, {name: "n"}, A + "-b", foo(), `t`);');
  let args;
  h.walk(p.sf, (n) => { if (ts.isCallExpression(n) && h.calleeName(n) === 'f') args = n.arguments; });
  const consts = new Map([['A', 'a']]);
  assert.deepEqual([...args].map((a) => h.resolveString(a, consts)), ['lit', 'a', 'n', 'a-b', null, 't']);
});

test('literal(): objects/arrays/negatives; undefined when dynamic', { skip }, () => {
  const h = createHelpers(ts);
  const p = h.parseFile('a.ts', 'f({ a: 1, "b": [true, null, -2], c: { d: "x" } }); g({ a: foo });');
  const objs = [];
  h.walk(p.sf, (n) => { if (ts.isCallExpression(n)) objs.push(n.arguments[0]); });
  assert.deepEqual(h.literal(objs[0]), { a: 1, b: [true, null, -2], c: { d: 'x' } });
  assert.equal(h.literal(objs[1]), undefined);
});

test('prop() finds property initializers incl. shorthand', { skip }, () => {
  const h = createHelpers(ts);
  const p = h.parseFile('a.ts', 'const x = 1; f({ eventName: A.B, x });');
  let o;
  h.walk(p.sf, (n) => { if (ts.isCallExpression(n)) o = n.arguments[0]; });
  assert.equal(h.text(h.prop(o, 'eventName')), 'A.B');
  assert.equal(h.text(h.prop(o, 'x')), 'x');
  assert.equal(h.prop(o, 'nope'), null);
});

test('enumObjects: exports.X = {...} (as in utils events.js) and TS enum emit', { skip }, () => {
  const dir = tmpdir();
  const f = path.join(dir, 'events.js');
  write(f, `exports.ProductWorkflowEvents = {\n  /** doc */\n  CREATED: "product.created",\n  UPDATED: "product.updated",\n};\nvar E;\n(function (E) {\n  E["A"] = "a.b";\n})(E || (exports.E = E = {}));\n`);
  const e = createHelpers(ts).enumObjects(f);
  assert.deepEqual(e.ProductWorkflowEvents, { CREATED: 'product.created', UPDATED: 'product.updated' });
  assert.deepEqual(e.E, { A: 'a.b' });
});

test('TS source: named-import call, export const, .tsx parsing', { skip }, () => {
  const h = createHelpers(ts);
  const p = h.parseFile('w.tsx', 'import {createWorkflow} from "@medusajs/framework/workflows-sdk";\nexport const wf = createWorkflow("my-wf", () => <div/>);');
  let call;
  h.walk(p.sf, (n) => { if (ts.isCallExpression(n) && h.calleeName(n) === 'createWorkflow') call = n; });
  assert.equal(h.exportNameOf(call), 'wf');
  assert.equal(h.resolveString(call.arguments[0], new Map()), 'my-wf');
  assert.equal(h.lineOf(p.sf, call), 2);
});

test('walkFiles sorted, skips node_modules', () => {
  const d = tmpdir();
  write(path.join(d, 'b.js')); write(path.join(d, 'a', 'x.js')); write(path.join(d, 'node_modules', 'n.js')); write(path.join(d, 'c.txt'));
  assert.deepEqual(walkFiles(d, (_p, n) => n.endsWith('.js')).map((p) => path.relative(d, p)), ['a/x.js', 'b.js']);
});

test('loadTs: resolves from project dir (hoisted ancestor); E_NO_TS exit 3 shape', { skip }, () => {
  const t = loadTs({ backend: '/opt/projects/hites/apps/backend', root: '/opt/projects/hites' });
  assert.equal(typeof t.createSourceFile, 'function');
  const e = new AtlasError('x', 'E_NO_TS', 3);
  assert.equal(e.exit, 3);
});
