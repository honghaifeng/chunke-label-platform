<script setup lang="ts">
import { taskStatusTag } from '@/api/state'

defineProps<{ text: string; color?: string }>()
</script>

<template>
  <span class="tag" :class="color || taskStatusTag(text)">{{ text }}</span>
</template>
