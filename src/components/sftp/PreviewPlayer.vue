<script setup lang="ts">
import AppTooltip from "../AppTooltip.vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { AudioLines, Maximize, Minimize, Pause, Play, Volume2, VolumeX } from "@lucide/vue";

defineProps<{
  kind: string;
  src: string;
  name: string;
}>();
const emit = defineEmits<{
  error: [];
}>();
const { t } = useI18n();
const root = ref<HTMLDivElement | null>(null);
const player = ref<HTMLMediaElement | null>(null);
const playing = ref(false);
const position = ref(0);
const duration = ref(0);
const volume = ref(1);
const muted = ref(false);
const silent = computed(() => muted.value || !volume.value);
const fullscreen = ref(false);
const canExpand = document.fullscreenEnabled;

function clock(value: number) {
  const seconds = Math.floor(value);
  const minutes = Math.floor(seconds / 60);
  return [...(minutes >= 60 ? [Math.floor(minutes / 60), minutes % 60] : [minutes]), seconds % 60]
    .map((part, index) => (index ? String(part).padStart(2, "0") : part))
    .join(":");
}

async function togglePlay() {
  const media = player.value;
  if (!media) return;
  if (!media.paused) return media.pause();
  try {
    await media.play();
  } catch (error) {
    if ((error as { name?: string } | null)?.name !== "AbortError") emit("error");
  }
}

function focusAndTogglePlay() {
  root.value?.focus();
  void togglePlay();
}

function onPlayerKey(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const media = player.value;
  if (!media) return;
  if (event.key === " " && event.target === root.value) {
    if (!event.repeat) void togglePlay();
  } else if (event.key === "m") {
    if (!event.repeat) toggleMute();
  } else if (event.key === "f" && canExpand && media.localName === "video") {
    if (!event.repeat) void toggleFullscreen();
  } else if (duration.value && event.target === root.value && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
    const step = event.key === "ArrowLeft" ? -5 : 5;
    media.currentTime = Math.max(0, Math.min(duration.value, media.currentTime + step));
  } else return;
  event.preventDefault();
  event.stopPropagation();
}

function syncFullscreen() {
  fullscreen.value = document.fullscreenElement === root.value;
}

// fullscreenchange 从 document 派发且不向子元素冒泡，Esc 退出全屏只能靠 document 监听。
onMounted(() => document.addEventListener("fullscreenchange", syncFullscreen));
onBeforeUnmount(() => document.removeEventListener("fullscreenchange", syncFullscreen));

function toggleMute() {
  muted.value = !silent.value;
  if (!volume.value) volume.value = 1;
}

async function toggleFullscreen() {
  const el = root.value;
  if (!el) return;
  try {
    if (fullscreen.value) await document.exitFullscreen();
    else await el.requestFullscreen();
  } catch {
    // 嵌入式 WebView 可能禁用全屏，保留当前播放状态。
    fullscreen.value = document.fullscreenElement === root.value;
  }
}

function onDurationChange(event: Event) {
  const media = event.currentTarget as HTMLMediaElement | null;
  duration.value = media && Number.isFinite(media.duration) ? media.duration : 0;
}

function onTimeUpdate(event: Event) {
  const media = event.currentTarget as HTMLMediaElement | null;
  if (media) position.value = media.currentTime;
}

function onSeek(event: Event) {
  const input = event.currentTarget as HTMLInputElement | null;
  if (input && player.value) player.value.currentTime = input.valueAsNumber;
}

function onVolumeInput(event: Event) {
  const input = event.currentTarget as HTMLInputElement | null;
  if (!input) return;
  volume.value = input.valueAsNumber;
  muted.value = false;
}
</script>

<template>
  <div
    ref="root"
    class="player"
    :class="kind"
    tabindex="0"
    :aria-label="name"
    @keydown="onPlayerKey"
  >
    <component
      :is="kind"
      ref="player"
      preload="metadata"
      :src="src"
      :volume.prop="volume"
      :muted.prop="muted"
      playsinline
      @click="focusAndTogglePlay"
      @play="playing = true"
      @pause="playing = false"
      @durationchange="onDurationChange"
      @timeupdate="onTimeUpdate"
      @error="emit('error')"
    />
    <div
      v-if="kind === 'audio'"
      class="track"
    >
      <AudioLines
        :size="44"
        :stroke-width="1.5"
      />
      <strong>{{ name }}</strong>
    </div>
    <div class="controls">
      <AppTooltip
        :content="t(playing ? 'sftp.preview.pause' : 'sftp.preview.play')"
        side="top"
      >
        <button
          :aria-label="t(playing ? 'sftp.preview.pause' : 'sftp.preview.play')"
          type="button"
          class="sftp-icon-button play-button"
          @click="focusAndTogglePlay"
        >
          <component
            :is="playing ? Pause : Play"
            :size="17"
            fill="currentColor"
          />
        </button>
      </AppTooltip>
      <span>{{ clock(position) }} / {{ clock(duration) }}</span>
      <input
        class="seek"
        type="range"
        min="0"
        :max="duration"
        step="0.1"
        :value="position"
        :disabled="!duration"
        :aria-label="t('sftp.preview.seek')"
        @input="onSeek"
      >
      <AppTooltip
        :content="t(silent ? 'sftp.preview.unmute' : 'sftp.preview.mute')"
        side="top"
      >
        <button
          :aria-label="t(silent ? 'sftp.preview.unmute' : 'sftp.preview.mute')"
          type="button"
          class="sftp-icon-button"
          @click="toggleMute"
        >
          <component
            :is="silent ? VolumeX : Volume2"
            :size="17"
          />
        </button>
      </AppTooltip>
      <input
        class="volume"
        type="range"
        min="0"
        max="1"
        step="0.05"
        :value="silent ? 0 : volume"
        :aria-label="t('sftp.preview.volume')"
        @input="onVolumeInput"
      >
      <AppTooltip
        v-if="kind === 'video' && canExpand"
        :content="t(fullscreen ? 'sftp.preview.exitFullscreen' : 'sftp.preview.fullscreen')"
        side="top"
      >
        <button
          :aria-label="t(fullscreen ? 'sftp.preview.exitFullscreen' : 'sftp.preview.fullscreen')"
          type="button"
          class="sftp-icon-button"
          @click="toggleFullscreen"
        >
          <component
            :is="fullscreen ? Minimize : Maximize"
            :size="16"
          />
        </button>
      </AppTooltip>
    </div>
  </div>
</template>

<style scoped lang="scss">
.player {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  container-type: inline-size;
}

video {
  min-height: 0;
  flex: 1;
  width: 100%;
  object-fit: contain;
  cursor: pointer;
}

.audio {
  justify-content: safe center;
  overflow: auto;
}

.track {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  justify-items: center;
  gap: var(--space-3);
  padding: var(--space-4);
  color: var(--accent);

  strong {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-primary);
  }
}

.controls {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 8px 12px;
  background: var(--bg-secondary);
  border-top: 1px solid var(--border-light);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;

  .play-button {
    border-radius: 50%;
    color: white;
    background: var(--accent);
  }

  input {
    min-width: 0;
    accent-color: var(--accent);
    cursor: pointer;

    &:disabled {
      cursor: default;
    }
  }
}

.audio .controls {
  width: min(92%, 560px);
  align-self: center;
  border: 1px solid var(--border-light);
  border-radius: 12px;
}

.seek {
  flex: 1;
}

.volume {
  width: 68px;
}

@container (width < 450px) {
  .controls {
    flex-wrap: wrap;
  }

  .seek {
    order: -1;
    flex-basis: 100%;
  }

  .controls span {
    margin-right: auto;
  }

  .volume {
    max-width: 14cqi;
  }
}
</style>
