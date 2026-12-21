<script setup lang="ts">
import type { OutlineTreeItem } from "../outlineTree";

defineOptions({ name: "OutlineTreeNode" });

defineProps<{
  node: OutlineTreeItem;
  activeIndex: number;
}>();

const emit = defineEmits<{
  (e: "select", index: number): void;
}>();
</script>

<template>
  <div class="ol-node" role="none">
    <div
      :id="`outline-item-${node.index}`"
      :data-idx="node.index"
      class="outline-item"
      :class="[`lv${node.depth + 1}`, { active: node.index === activeIndex }]"
      role="option"
      :aria-selected="node.index === activeIndex"
      @click="emit('select', node.index)"
    >
      <span class="bar" />
      <span class="label">{{ node.item.text }}</span>
    </div>
    <div v-if="node.children.length" class="ol-children" role="group">
      <OutlineTreeNode
        v-for="child in node.children"
        :key="`${child.index}-${child.item.line}`"
        :node="child"
        :active-index="activeIndex"
        @select="emit('select', $event)"
      />
    </div>
  </div>
</template>