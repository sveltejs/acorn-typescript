# Changelog

## 2.0.0

### Major Changes

- Dynamic import attributes are now only exposed on `ImportExpression.options`, matching acorn and ESTree. They were previously exposed as `ImportExpression.arguments`, which caused ESTree printers such as esrap to print them twice. Consumers reading `node.arguments` on dynamic imports should read `node.options` instead. ([#110](https://github.com/sveltejs/acorn-typescript/pull/110))

  Require Acorn `^8.14.0`, which introduced dynamic import options. Parsing a dynamic import with a second argument also requires `ecmaVersion: 16` (ES2025) or later, or `'latest'`; the plugin now follows Acorn's language-version gate.

- Emit `Identifiers` for `TSTypeParameter` names rather than raw strings. ([#168](https://github.com/sveltejs/acorn-typescript/pull/168))

  Both TypeScript and latest Babel emit `TSTypeParameter#name` as an `Identifier`
  node rather than a raw string. It makes sense that we align with that behaviour.

  Any AST traversal will have to update like so:

  ```diff
  if (node.type === 'TSTypeParameter') {
  - console.log(node.name);
  + console.log(node.name.name);
  }
  ```

### Patch Changes

- Parse an anonymous default-exported class with an `implements` clause or the `abstract` modifier, e.g. `export default class implements I {}` and `export default abstract class<T> extends B {}`, matching TypeScript. An anonymous class whose first clause is `implements` now has `id: null`. ([#113](https://github.com/sveltejs/acorn-typescript/pull/113))

- Parse a generic async arrow function that follows an `await` or `yield` in the same function, e.g. `async function f() { await g(); const fn = async <T>(value: T) => value; }`. The earlier `await` or `yield` was mistaken for one in the arrow's default parameters, so parsing fell back to a call expression and failed with "Unexpected token". ([#164](https://github.com/sveltejs/acorn-typescript/pull/164))

- Add file extensions to internal imports to ensure we use standard ES modules. ([#115](https://github.com/sveltejs/acorn-typescript/pull/115))

- fix: parse a parenthesized consequent followed by an arrow function alternate, e.g. `a ? (b) : c => d` ([#179](https://github.com/sveltejs/acorn-typescript/pull/179))

- Accept a generic arrow function whose single type parameter has a constraint or default in JSX mode, e.g. `<T extends string>(value: T) => value` and `<T = string>(value: T) => value`, matching TypeScript. Only a bare `<T>(...) => ...` remains reserved. ([#111](https://github.com/sveltejs/acorn-typescript/pull/111))

- Allow an `as`/`satisfies` expression as the left operand of `**`, e.g. `0 as number ** 1`. ([#57](https://github.com/sveltejs/acorn-typescript/pull/57))

- Reuse the TypeScript keyword matcher while scanning identifiers. ([#98](https://github.com/sveltejs/acorn-typescript/pull/98))

## 1.0.13

### Patch Changes

- Preserve TypeScript assertion wrappers in assignment target AST nodes. ([#71](https://github.com/sveltejs/acorn-typescript/pull/71))

- fix: parse const type parameters on classes ([#59](https://github.com/sveltejs/acorn-typescript/pull/59))

- fix: parse type arguments on decorators ([#66](https://github.com/sveltejs/acorn-typescript/pull/66))

- fix: disambiguate type arguments from greater-than operators ([#63](https://github.com/sveltejs/acorn-typescript/pull/63))

- fix: parse type predicates for parameters named asserts ([#65](https://github.com/sveltejs/acorn-typescript/pull/65))

- Register enum declarations as local runtime bindings. ([#86](https://github.com/sveltejs/acorn-typescript/pull/86))

- Restore parser state and discard callback events from abandoned parse branches. ([#84](https://github.com/sveltejs/acorn-typescript/pull/84))

- fix: parse keywords used as tuple labels ([#61](https://github.com/sveltejs/acorn-typescript/pull/61))

- fix: parse keywords used as type references ([#68](https://github.com/sveltejs/acorn-typescript/pull/68))

## 1.0.12

### Patch Changes

- Preserve parameters in generic async arrow function AST nodes. ([#73](https://github.com/sveltejs/acorn-typescript/pull/73))

- fix: isolate namespace variable scopes ([#92](https://github.com/sveltejs/acorn-typescript/pull/92))

- Parse decorators on declared and declared abstract classes. ([#77](https://github.com/sveltejs/acorn-typescript/pull/77))

- Decode astral JSX numeric entities and ignore inherited entity table names. ([#81](https://github.com/sveltejs/acorn-typescript/pull/81))

- Parse JSX spread children as `JSXSpreadChild` nodes. ([#79](https://github.com/sveltejs/acorn-typescript/pull/79))

- Allow `static` auto-accessor class fields. ([#88](https://github.com/sveltejs/acorn-typescript/pull/88))

- Parse TypeScript expressions beginning with `<` as yield arguments. ([#75](https://github.com/sveltejs/acorn-typescript/pull/75))

## 1.0.11

### Patch Changes

- fix: const initializer in ambient context ([#52](https://github.com/sveltejs/acorn-typescript/pull/52))

- fix: avoid emitting duplicate comments ([#50](https://github.com/sveltejs/acorn-typescript/pull/50))

- fix: allow `in` operator inside parenthesized expressions in a `for` loop initializer ([#53](https://github.com/sveltejs/acorn-typescript/pull/53))

- Fix dts ambient declaration export validation. ([#54](https://github.com/sveltejs/acorn-typescript/pull/54))

## 1.0.10

### Patch Changes

- fix: use user-provided acorn-copy for ts plugin ([#42](https://github.com/sveltejs/acorn-typescript/pull/42))

- fix: support namespace declaration merging ([#34](https://github.com/sveltejs/acorn-typescript/pull/34))

## 1.0.9

### Patch Changes

- fix: AssignmentPattern `loc.start` should be assigned a Position vs a Location ([#38](https://github.com/sveltejs/acorn-typescript/pull/38))

- fix: parse private method overloads ([#30](https://github.com/sveltejs/acorn-typescript/pull/30))

- fix: exit scope for bodiless class methods to pass export validation ([#33](https://github.com/sveltejs/acorn-typescript/pull/33))

- fix: parse generic types in object methods/getters/setters ([#35](https://github.com/sveltejs/acorn-typescript/pull/35))

- fix: support decorators on abstract classes ([#28](https://github.com/sveltejs/acorn-typescript/pull/28))

## 1.0.8

### Patch Changes

- fix: handle decorators after type declarations ([#26](https://github.com/sveltejs/acorn-typescript/pull/26))

## 1.0.7

### Patch Changes

- fix: support mixed labeled and unlabeled tuple types ([#24](https://github.com/sveltejs/acorn-typescript/pull/24))

## 1.0.6

### Patch Changes

- fix: correctly parse async arrow functions with generics ([#19](https://github.com/sveltejs/acorn-typescript/pull/19))

- perf: avoid garbage collection in token type utilities. ([#18](https://github.com/sveltejs/acorn-typescript/pull/18))

- fix: support `export type *` ([#10](https://github.com/sveltejs/acorn-typescript/pull/10))

## 1.0.5

### Patch Changes

- fix: allow type casts during reassignments ([`57b6335`](https://github.com/sveltejs/acorn-typescript/commit/57b63356d7e3bf24315142cde6e1b263f03ef515))

## 1.0.4

### Patch Changes

- fix: ensure scope is entered correctly ([`1697562`](https://github.com/sveltejs/acorn-typescript/commit/16975621b44b3f2838f6d1a9bac6197f87c49570))

## 1.0.3

### Patch Changes

- fix: allow override modifier in class that extends another class ([`cd3843e`](https://github.com/sveltejs/acorn-typescript/commit/cd3843e85e0d83dc9f75445d908eb0101f7b4d2a))

- fix: avoid validating arrow function parameters too early ([`f184d66`](https://github.com/sveltejs/acorn-typescript/commit/f184d66c339d00ee7103a9a24595bed76ddf19b0))

- fix: handle class/function identifier names inside template literal ([`8819aa1`](https://github.com/sveltejs/acorn-typescript/commit/8819aa10cbc086d11aa94a728cd7f80674f31ff3))

- fix: typeParameters->typeArguments in some places to align with TSESTree spec ([`bc39dcb`](https://github.com/sveltejs/acorn-typescript/commit/bc39dcb0702c9ccd563abba2a3d5d9d9d58e4104))

- fix: correct end position, remove obsolete index ([`f35b64e`](https://github.com/sveltejs/acorn-typescript/commit/f35b64eb74d2acaa63f464728d9962dada9c5b6f))

## 1.0.2

### Patch Changes

- fix: support const modifier in generic type parameters ([`0c11e2b`](https://github.com/sveltejs/acorn-typescript/commit/0c11e2b0bd88d484fc978049b374c7232d75b688))

- fix: allow declaration merging ([`35e1a3b`](https://github.com/sveltejs/acorn-typescript/commit/35e1a3b157823d6d6a37621e1733ec5d64e15277))

- fix: support type annotation on rest parameters in arrow function ([`847d787`](https://github.com/sveltejs/acorn-typescript/commit/847d78793fe40075dcaa720e6311970da41c808a))

- fix: support non-null expressions in more places ([`6267f0c`](https://github.com/sveltejs/acorn-typescript/commit/6267f0cf2defaa74655e0743d3700b6b37647a8d))

## 1.0.1

### Patch Changes

- fix: parse type assertions ([#1](https://github.com/sveltejs/acorn-typescript/pull/1))

## 1.0.0 / acorn-typescript

This project started as a fork of https://github.com/TyrealHu/acorn-typescript

Version 1.0 of `@sveltejs/acorn-typescript` has some breaking changes compared to the original `acorn-typescript` project:

- Only named export (i.e. you have to do `import { tsPlugin } from '@sveltejs/acorn-typescript';`, a default export is no longer provided)
- ESM only (no CJS build)
- JSX parsing is disabled by default now (you can turn it back on by passing `{ jsx: true }`)
- `allowSatisfies` option was removed, `satisfies` operator is always parsed now
- `index` on `loc` was removed
- `typeParameters` is now `typeArguments` in some places (like `TSTypeReference`) to align with the TSESTree spec

Changelog of the project this originated from: https://github.com/TyrealHu/acorn-typescript/CHANGELOG.md
