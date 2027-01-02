<script setup lang="ts">
import { computed } from "vue";
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { openExternalUrl } from "../services/appInfo.ts";

const props = defineProps<{ source: string }>();

// 发布说明来自外部，禁用原始 HTML 和远程图片，链接仅由系统浏览器打开。
const markdown = new Marked({
  breaks: true,
  renderer: {
    html: () => "",
    image: () => "",
    link(token) {
      if (!/^https:\/\//i.test(token.href)) {
        return this.parser.parseInline(token.tokens);
      }
      return false;
    },
  },
});

const html = computed(() =>
  DOMPurify.sanitize(markdown.parse(props.source, { async: false }), {
    ALLOWED_TAGS: [
      "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "strong", "em",
      "del", "a", "ul", "ol", "li", "pre", "code", "blockquote", "table",
      "thead", "tbody", "tr", "th", "td",
    ],
    ALLOWED_ATTR: ["href", "title", "start"],
    ALLOWED_URI_REGEXP: /^https:\/\//i,
    ALLOW_DATA_ATTR: false,
  }),
);

function openLink(event: MouseEvent) {
  if (!(event.target instanceof Element)) return;
  const link = event.target.closest("a[href]");
  if (!(link instanceof HTMLAnchorElement)) return;
  event.preventDefault();
  if (link.protocol === "https:") return openExternalUrl(link.href);
}
</script>

<template>
  <!-- eslint-disable vue/no-v-html -->
  <article
    class="release-notes"
    @click="openLink"
    @auxclick.prevent
    v-html="html"
  />
  <!-- eslint-enable vue/no-v-html -->
</template>

<style lang="scss">
.release-notes {
  overflow-wrap: anywhere;
  color: var(--text-primary);

  :is(h1, h2, h3, h4, h5, h6) {
    margin: 1.3em 0 0.5em;
    font-size: 1.08em;
    font-weight: 600;
    line-height: 1.45;
  }

  :is(h1, h2):not(:first-child) {
    padding-top: 1em;
    border-top: 1px solid var(--border);
  }

  :is(p, ul, ol, blockquote, pre, table) {
    margin: 0.6em 0;
  }

  > :first-child {
    margin-top: 0;
  }

  > :last-child {
    margin-bottom: 0;
  }

  ul, ol {
    padding-inline-start: 1.5em;
    list-style: revert;
  }

  li + li {
    margin-top: 0.45em;
  }

  li::marker, a {
    color: var(--accent);
  }

  a {
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  code {
    padding: 0.12em 0.4em;
    border-radius: 4px;
    background: var(--border-light);
    font: 0.92em var(--font-mono);
  }

  a code {
    color: inherit;
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }

  pre {
    padding: 0.75em;
    overflow: auto;
    border-radius: 6px;
    background: var(--border-light);
  }

  pre code {
    padding: 0;
  }

  blockquote {
    padding-inline-start: 0.9em;
    border-inline-start: 3px solid var(--accent);
    color: var(--text-secondary);
  }

  table {
    border-collapse: collapse;
  }

  th, td {
    padding: 0.3em 0.6em;
    border: 1px solid var(--border);
  }
}
</style>
