<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { Activity, Gauge, Network } from "@lucide/vue";
import { formatLatency } from "./performanceFormatters.ts";
import { usePerformanceMetrics } from "./usePerformanceMetrics.ts";
import { connectionCan } from "../../utils/connectionCapabilities.ts";

interface PerformanceConnectionSummary {
  id?: string | null;
  capabilities?: Record<string, boolean | undefined> | null;
}

const props = withDefaults(
  defineProps<{
    activeConnection?: PerformanceConnectionSummary | null;
    runtimeMetrics?: Record<string, unknown> | null;
  }>(),
  { activeConnection: null, runtimeMetrics: null },
);

const { t, locale } = useI18n();
const hasMetrics = computed(() => connectionCan(props.activeConnection, "metrics"));
const metricsProps = {
  get activeConnection() {
    const connection = props.activeConnection;
    return connection ? { ...connection, id: connection.id ?? undefined } : connection;
  },
  get runtimeMetrics() {
    return props.runtimeMetrics;
  },
};
const { detailRows, latencyMs, networkRates, runtimeUnavailable, statCards } =
  usePerformanceMetrics(metricsProps, t, locale);
</script>

<template>
  <div class="workspace-sidebar-pane workspace-sidebar-pane-performance">
    <section class="perf-panel-header">
      <div class="workspace-sidebar-section-head">
        <div class="workspace-sidebar-section-icon">
          <Gauge
            :size="16"
            stroke-width="1.8"
          />
        </div>
        <div class="perf-panel-heading">
          <div class="workspace-sidebar-section-kicker">
            {{ t("sidebar.performanceKicker") }}
          </div>
          <div class="workspace-sidebar-section-title">
            {{ t("overview.runtime.title") }}
          </div>
        </div>
      </div>
      <div
        v-if="hasMetrics && !runtimeUnavailable && latencyMs != null"
        class="perf-live-pill"
      >
        <span class="perf-live-dot" />
        <span>{{ formatLatency(latencyMs) }}</span>
      </div>
    </section>

    <template v-if="hasMetrics">
      <div
        v-if="!runtimeUnavailable"
        class="perf-dashboard"
      >
        <section class="perf-stat-grid">
          <div
            v-for="card in statCards"
            :key="card.id"
            class="perf-stat-card"
            :class="`perf-tone-${card.tone}`"
          >
            <div class="perf-stat-head">
              <span class="perf-stat-icon">
                <component
                  :is="card.icon"
                  :size="14"
                  stroke-width="1.8"
                />
              </span>
              <span class="perf-stat-label">{{ card.label }}</span>
            </div>
            <div class="perf-stat-value">
              {{ card.value }}
            </div>
            <div
              aria-hidden="true"
              class="perf-meter"
            >
              <span :style="{ '--perf-meter-value': `${card.meter ?? 0}%` }" />
            </div>
            <div class="perf-stat-hint">
              {{ card.hint }}
            </div>
          </div>
          <div class="perf-stat-card perf-network perf-tone-info">
            <div class="perf-stat-head">
              <span class="perf-stat-icon">
                <Network :size="14" />
              </span>
              {{ t("overview.runtime.network") }}
            </div>
            <svg
              class="perf-network-chart"
              viewBox="0 0 300 32"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <path
                v-for="rate in networkRates"
                :key="rate.tone"
                :class="`perf-tone-${rate.tone}`"
                :d="rate.path"
                fill="none"
                stroke="var(--perf-tone)"
                stroke-width="1.8"
                stroke-linejoin="round"
                stroke-linecap="round"
                vector-effect="non-scaling-stroke"
              />
            </svg>
            <div
              v-for="rate in networkRates"
              :key="rate.tone"
              class="perf-network-rate"
              :class="`perf-tone-${rate.tone}`"
            >
              <span class="perf-stat-head">
                <span class="perf-stat-icon">
                  <component
                    :is="rate.icon"
                    :size="14"
                    aria-hidden="true"
                  />
                </span>
                {{ rate.label }}
              </span>
              <strong class="perf-stat-value">{{ rate.value }}</strong>
            </div>
          </div>
        </section>

        <section class="perf-detail-card">
          <div class="perf-detail-title">
            {{ t("overview.runtime.details") }}
          </div>
          <div class="perf-detail-rows">
            <div
              v-for="row in detailRows"
              :key="row[0]"
              class="perf-detail-row"
            >
              <span>{{ row[0] }}</span>
              <strong>{{ row[1] }}</strong>
            </div>
          </div>
        </section>
      </div>

      <div
        v-else
        class="perf-empty"
      >
        <div class="workspace-sidebar-inline-note">
          {{ t("overview.runtime.unavailable") }}
        </div>
      </div>
    </template>

    <section
      v-else
      class="perf-empty"
    >
      <div class="workspace-sidebar-empty-state">
        <Activity
          :size="18"
          stroke-width="1.8"
          class="text-text-tertiary"
        />
        <div>
          <strong>{{ t("sidebar.performanceUnavailableTitle") }}</strong>
          <span>{{ t("sidebar.performanceUnavailableDesc") }}</span>
        </div>
      </div>
    </section>
  </div>
</template>
