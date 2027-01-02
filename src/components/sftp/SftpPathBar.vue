<script setup lang="ts">
import AppTooltip from "../AppTooltip.vue";
import { nextTick, ref, type ComponentPublicInstance } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronRight, ChevronUp, LoaderCircle, Search } from "@lucide/vue";

const { t } = useI18n();

withDefaults(
  defineProps<{
    editablePath?: string;
    editingPath?: boolean;
    editPathLabel: string;
    pathCrumbs?: Array<{ label: string; path: string }>;
    pathLoading?: boolean;
    remoteParent?: string;
    remotePathLabel: string;
    remoteQuery?: string;
    searchLabel: string;
    setPathInputRef?: (element: Element | ComponentPublicInstance | null) => void;
  }>(),
  {
    editablePath: "",
    editingPath: false,
    pathCrumbs: () => [],
    pathLoading: false,
    remoteParent: "",
    remoteQuery: "",
    setPathInputRef: () => {},
  },
);

const emit = defineEmits<{
  cancelPathEdit: [];
  editPath: [];
  navigate: [path: string];
  navigateParent: [];
  submitPathEdit: [];
  "update:editablePath": [value: string];
  "update:remoteQuery": [value: string];
}>();

const pathTriggerRef = ref<HTMLButtonElement | null>(null);

function updateEditablePath(event: Event) {
  emit("update:editablePath", (event.currentTarget as HTMLInputElement).value);
}

function updateRemoteQuery(event: Event) {
  emit("update:remoteQuery", (event.currentTarget as HTMLInputElement).value);
}

// 只有 Enter 提交与 Esc 取消是显式离开输入框动作，焦点交给替代它的触发按钮；
// blur 提交不接管焦点，让焦点自然落在用户点击或 Tab 到达的元素上。
function focusTriggerAfterCommit() {
  nextTick(() => pathTriggerRef.value?.focus({ preventScroll: true }));
}

function submitFromInput() {
  emit("submitPathEdit");
  focusTriggerAfterCommit();
}

function cancelFromInput() {
  emit("cancelPathEdit");
  focusTriggerAfterCommit();
}
</script>

<template>
  <section class="sftp-pathbar">
    <AppTooltip
      :content="t('sftp.parentDirectoryLabel')"
      side="top"
    >
      <button
        type="button"
        class="sftp-icon-button"
        :disabled="!remoteParent"
        :aria-label="t('sftp.parentDirectoryLabel')"
        @click="$emit('navigateParent')"
      >
        <ChevronUp
          :size="15"
          stroke-width="2"
        />
      </button>
    </AppTooltip>
    <div
      class="sftp-path-shell"
      :class="{ 'is-editing': editingPath }"
      @click="$emit('editPath')"
    >
      <form
        v-if="editingPath"
        class="sftp-path-edit"
        @submit.prevent="submitFromInput"
      >
        <input
          :ref="setPathInputRef"
          :value="editablePath"
          class="sftp-path-input"
          :aria-label="remotePathLabel"
          @input="updateEditablePath"
          @click.stop
          @keydown.esc.stop.prevent="cancelFromInput"
          @blur="$emit('submitPathEdit')"
        >
      </form>
      <nav
        v-else
        class="sftp-crumbs"
        :aria-label="remotePathLabel"
        @dblclick="$emit('editPath')"
      >
        <template
          v-for="(crumb, index) in pathCrumbs"
          :key="`${crumb.path}-${index}`"
        >
          <AppTooltip
            :disabled="crumb.path === crumb.label"
            :content="crumb.path"
            side="top"
          >
            <button
              type="button"
              class="sftp-crumb"
              :aria-current="index === pathCrumbs.length - 1 ? 'location' : undefined"
              @click.stop="$emit('navigate', crumb.path)"
            >
              {{ crumb.label }}
            </button>
          </AppTooltip>
          <ChevronRight
            v-if="index < pathCrumbs.length - 1"
            :size="13"
            stroke-width="1.8"
          />
        </template>
        <LoaderCircle
          v-if="pathLoading"
          :size="14"
          stroke-width="1.9"
          class="animate-spin"
        />
      </nav>
      <button
        v-if="!editingPath"
        ref="pathTriggerRef"
        type="button"
        class="sftp-path-text-button"
        @click.stop="$emit('editPath')"
      >
        {{ editPathLabel }}
      </button>
    </div>
    <div class="sftp-search">
      <Search
        :size="14"
        stroke-width="1.8"
      />
      <input
        :value="remoteQuery"
        class="ui-fill-block min-w-0 ui-fill-inline border-0 bg-transparent text-sm text-text-primary outline-none"
        type="search"
        :aria-label="searchLabel"
        :placeholder="searchLabel"
        @keydown.esc.stop="$emit('update:remoteQuery', '')"
        @input="updateRemoteQuery"
      >
    </div>
  </section>
</template>
