<script setup lang="ts">
withDefaults(
  defineProps<{
    title: string;
    description?: string;
    pending?: boolean;
    submitLabel?: string;
  }>(),
  {
    description: "",
    pending: false,
    submitLabel: "",
  },
);

const emit = defineEmits<{
  submit: [];
}>();
</script>

<template>
  <div class="remote-desktop-overlay">
    <form
      class="remote-desktop-overlay-card"
      role="dialog"
      :aria-label="title"
      @submit.prevent="emit('submit')"
    >
      <span
        v-if="pending"
        class="remote-desktop-spinner"
      />
      <h3 class="remote-desktop-overlay-title">
        {{ title }}
      </h3>
      <p
        v-if="description"
        class="remote-desktop-overlay-desc"
      >
        {{ description }}
      </p>
      <slot />
      <button
        v-if="!pending && submitLabel"
        type="submit"
        class="ui-button-primary"
      >
        {{ submitLabel }}
      </button>
    </form>
  </div>
</template>
