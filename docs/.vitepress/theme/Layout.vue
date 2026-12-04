<script setup lang="ts">
import DefaultTheme from 'vitepress/theme'

// 复用 VitePress 默认布局，只在底部插槽挂载全局问答组件
// AskAI 已在 index.ts 中全局注册
const { Layout } = DefaultTheme
</script>

<template>
  <Layout>
    <template #layout-bottom>
      <AskAI />
    </template>
  </Layout>
</template>
