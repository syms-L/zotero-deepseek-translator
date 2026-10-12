// @ts-check Let TS check this config file

import zotero from "@zotero-plugin/eslint-config";

export default zotero({
  overrides: [
    {
      files: ["**/*.ts"],
      rules: {
        // We disable this rule here because the template
        // contains some unused examples and variables
        "@typescript-eslint/no-unused-vars": "off",
      },
    },
    {
      // Build helpers under scripts/ run in Node, not inside the Zotero
      // sandbox, so they need the Node globals declared.
      files: ["scripts/**/*.mjs"],
      languageOptions: {
        globals: {
          Buffer: "readonly",
          console: "readonly",
          process: "readonly",
        },
      },
    },
    {
      // Plugin-owned ES modules under addon/ run inside Zotero's chrome module
      // scope, which exposes the Gecko/Zotero globals below.
      files: ["addon/**/*.mjs"],
      languageOptions: {
        globals: {
          ChromeUtils: "readonly",
          Components: "readonly",
          Services: "readonly",
          Zotero: "readonly",
        },
      },
    },
  ],
});
