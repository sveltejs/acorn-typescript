---
'@sveltejs/acorn-typescript': patch
---

fix: parse `type` written with an escape in import declarations and import or export specifiers, e.g. `import { \u0074ype a } from "m"`
