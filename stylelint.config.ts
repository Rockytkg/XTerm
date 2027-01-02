import type { Config } from "stylelint";

export default {
  extends: ["stylelint-config-standard"],
  ignoreFiles: ["dist/**", "node_modules/**", "src-tauri/target/**"],
  rules: {
    // Vue scoped 样式的深度选择器
    "selector-pseudo-class-no-unknown": [true, { ignorePseudoClasses: ["deep", "global"] }],
    // 状态选择器（:hover/:checked/:focus-visible）与嵌套规则按状态分组书写，强行按特异性排序会改变级联结果
    "no-descending-specificity": null,
  },
  overrides: [
    {
      files: ["**/*.vue"],
      customSyntax: "postcss-html",
      rules: {
        // Vue 的 v-bind() 在编译期转为运行时 CSS 变量引用，Stylelint 静态取值检查无法识别
        "declaration-property-value-no-unknown": null,
      },
    },
  ],
} satisfies Config;
