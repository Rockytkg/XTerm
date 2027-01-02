import { defineConfig } from "oxlint";

export default defineConfig({
  ignorePatterns: ["dist/**", "node_modules/**", "src-tauri/**", "data/**"],
  plugins: ["typescript", "unicorn", "oxc", "vue"],
  categories: {
    correctness: "error",
  },
  rules: {
    "no-unused-vars": [
      "error",
      {
        args: "after-used",
        argsIgnorePattern: "^_",
        caughtErrorsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
      },
    ],
    "typescript/consistent-type-imports": [
      "error",
      { prefer: "type-imports", fixStyle: "separate-type-imports", disallowTypeAnnotations: false },
    ],
    "typescript/no-explicit-any": "off",
    // 迭代前快照复制（如遍历中删除监听项）属于有意语义，不做“多余展开”误报。
    "unicorn/no-useless-spread": "off",
    "unicorn/no-useless-fallback-in-spread": "off",
    "unicorn/no-new-array": "off",
    "unicorn/no-thenable": "off",
  },
  overrides: [
    {
      files: ["tests/**/*.ts"],
      rules: {
        "typescript/no-non-null-assertion": "off",
      },
    },
  ],
});
