<script setup lang="ts">
import { computed } from "vue";
import type { Component } from "vue";
import { AppWindow, Cable, Globe2, Monitor, Server } from "@lucide/vue";
import { normalizeConnectionProtocol } from "../utils/connectionProtocols.ts";

const props = withDefaults(
  defineProps<{
    protocol?: string;
    size?: number;
    strokeWidth?: number;
  }>(),
  {
    protocol: "ssh",
    size: 18,
    strokeWidth: 1.8,
  },
);

const icons: Record<string, Component> = {
  ssh: Server,
  serial: Cable,
  telnet: Globe2,
  vnc: Monitor,
  rdp: AppWindow,
};
const normalizedProtocol = computed(() => normalizeConnectionProtocol(props.protocol));
</script>

<template>
  <span
    class="session-card-status"
    :data-protocol="normalizedProtocol"
    aria-hidden="true"
  >
    <component
      :is="icons[normalizedProtocol]"
      class="session-card-protocol-icon"
      :size="size"
      :stroke-width="strokeWidth"
    />
  </span>
</template>

<style lang="scss">
@layer components {
  .session-card-status {
    position: relative;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 38px;
    height: 38px;
    border-radius: var(--radius-lg);
    background: var(--accent-light);
    color: var(--accent);
  }

  .session-card-protocol-icon {
    position: relative;
    z-index: 1;
    display: block;
    pointer-events: none;
  }

  .session-card-status[data-protocol="telnet"] {
    background: oklch(95% 0.03 55deg);
    color: oklch(64% 0.12 48deg);
  }

  :root[data-theme="dark"] .session-card-status[data-protocol="telnet"] {
    background: oklch(31% 0.038 48deg);
    color: oklch(79% 0.1 55deg);
  }

  .session-card-status[data-protocol="serial"] {
    background: var(--success-bg);
    color: var(--success);
  }

  .session-card-status[data-protocol="vnc"] {
    background: oklch(93% 0.045 300deg);
    color: oklch(56% 0.17 300deg);
  }

  .session-card-status[data-protocol="rdp"] {
    background: oklch(93% 0.045 230deg);
    color: oklch(54% 0.15 230deg);
  }
}
</style>
