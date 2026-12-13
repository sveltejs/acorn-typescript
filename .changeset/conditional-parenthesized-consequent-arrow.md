---
'@sveltejs/acorn-typescript': patch
---

fix: parse a parenthesized consequent followed by an arrow function alternate, e.g. `a ? (b) : c => d`
