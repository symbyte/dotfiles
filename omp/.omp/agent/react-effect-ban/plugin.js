// Flags every way code can reach one of React's effect hooks, so the ban in
// ~/.omp/agent/RULES.md has no syntactic way around it.
//
// no-effect-use reports code that calls or passes an effect hook; a call is
// reported whole, callback included, so the caller can tell an existing effect
// from a new one by its text. no-module-load reports ways to hold the React
// module as a value (default or namespace imports, require, import(),
// subpaths, re-exports), which would let code look a hook up dynamically.

const effectHooks = new Set([
  'useEffect',
  'useLayoutEffect',
  'useInsertionEffect',
  'useEffectEvent',
  'experimental_useEffectEvent',
]);
const reactModule = /^react(\/.*)?$/;

// ESTree literals carry any primitive; only string module names and keys matter here.
const staticString = (node) => {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return undefined;
};

const keyName = (key, computed) => (!computed && key.type === 'Identifier' ? key.name : staticString(key));

const isReact = (source) => reactModule.test(staticString(source) ?? '');

const identifierName = (node) => (node.type === 'Identifier' ? node.name : undefined);

const isModuleLoader = (callee) => {
  if (callee.type === 'CallExpression') return identifierName(callee.callee) === 'createRequire';
  if (callee.type !== 'MemberExpression') return identifierName(callee) === 'require';
  const object = identifierName(callee.object);
  const property = keyName(callee.property, callee.computed);
  return (object === 'vi' && property === 'importActual')
    || (object === 'jest' && property === 'requireActual')
    || (object === 'require' && property === 'resolve');
};

// A hook passed around is reported where it appears; a called hook is reported as the whole call.
const useSite = (node) => (node.parent?.type === 'CallExpression' && node.parent.callee === node ? node.parent : node);

const isTypeOnlyReference = (node) => {
  const parent = node.parent;
  if (parent?.type === 'TSQualifiedName') return isTypeOnlyReference(parent);
  if (parent?.type === 'ExportSpecifier') return parent.exportKind === 'type' || parent.parent.exportKind === 'type';
  return parent?.type === 'TSTypeQuery' || parent?.type === 'TSTypeReference';
};

const noEffectUse = {
  meta: { messages: { use: 'React effect hook `{{name}}` is banned.' } },
  create(context) {
    const report = (node, name) => context.report({ node: useSite(node), messageId: 'use', data: { name } });
    return {
      ImportSpecifier(node) {
        const name = keyName(node.imported, false);
        const declaration = node.parent;
        if (!effectHooks.has(name)) return;
        if (declaration.importKind === 'type' || node.importKind === 'type') return;
        for (const variable of context.sourceCode.getDeclaredVariables(node)) {
          for (const { identifier } of variable.references) {
            if (!isTypeOnlyReference(identifier)) report(identifier, name);
          }
        }
      },
      MemberExpression(node) {
        const name = keyName(node.property, node.computed);
        if (effectHooks.has(name)) report(node, name);
      },
      Property(node) {
        if (node.parent?.type !== 'ObjectPattern') return;
        const name = keyName(node.key, node.computed);
        if (effectHooks.has(name)) report(node, name);
      },
    };
  },
};

const noModuleLoad = {
  meta: { messages: { load: 'Holding the React module as a value is banned; import hooks by name from "react".' } },
  create(context) {
    const report = (node) => context.report({ node, messageId: 'load' });
    return {
      ImportDeclaration(node) {
        if (!isReact(node.source) || node.importKind === 'type') return;
        if (staticString(node.source) !== 'react') return report(node);
        for (const specifier of node.specifiers) if (specifier.type !== 'ImportSpecifier') report(specifier);
      },
      ExportNamedDeclaration(node) {
        if (node.source && isReact(node.source) && node.exportKind !== 'type') report(node);
      },
      ExportAllDeclaration(node) {
        if (isReact(node.source) && node.exportKind !== 'type') report(node);
      },
      ImportExpression(node) {
        if (isReact(node.source)) report(node);
      },
      CallExpression(node) {
        if (isReact(node.arguments[0]) && isModuleLoader(node.callee)) report(node);
      },
    };
  },
};

export default {
  meta: { name: 'react-effect-ban' },
  rules: { 'no-effect-use': noEffectUse, 'no-module-load': noModuleLoad },
};
