---
'@sveltejs/acorn-typescript': patch
---

Include the type annotation in the source range of an async arrow function's rest parameter. For example, the `RestElement` in `async (...args: string[]) => args` now ends after `string[]` instead of after `args`.
