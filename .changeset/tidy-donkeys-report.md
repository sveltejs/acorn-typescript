---
'@sveltejs/acorn-typescript': patch
---

Report a syntax error instead of throwing `RangeError: Invalid array length` when `jsx` is enabled and a closing tag starts an expression, e.g. `x = </>;`.
