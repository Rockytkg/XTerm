import js from "@eslint/js";
import vue from "eslint-plugin-vue";
import globals from "globals";

export default [
  {
    ignores: [
      "dist/**",
      "public/pdfjs/**",
      "node_modules/**",
      "src-tauri/target/**",
      "src-tauri/gen/**",
      "src-tauri/vendor/**",
      // data/ 是应用默认的运行时数据目录（gitignore）：本地浏览器 profile、临时
      // 探针脚本等产物不参与 lint。
      "data/**",
    ],
  },
  js.configs.recommended,
  ...vue.configs["flat/recommended"],
  {
    files: ["**/*.{js,vue}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.browser,
        ...globals.es2024,
        ...globals.node,
      },
    },
    rules: {
      "vue/no-restricted-syntax": [
        "error",
        {
          selector:
            "VElement[rawName=/^[a-z]/] > VStartTag > VAttribute:is([key.name='title'], [key.argument.name='title'])",
          message: "移除重复的原生提示，必要时使用 AppTooltip。图标按钮请提供 aria-label。",
        },
      ],
      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
    },
  },
];
