export default {
  extends: ["@commitlint/config-conventional"],
  // Prose bodies may exceed 100 columns; the type, scope, subject and footer
  // still decide release classification.
  rules: { "body-max-line-length": [0] },
}
