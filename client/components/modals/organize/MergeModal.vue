<template>
  <modals-modal ref="modal" v-model="show" name="merge-books" :width="760" :height="'unset'" :processing="processing" persistent>
    <template #outer>
      <div class="absolute top-0 left-0 p-5 w-2/3 overflow-hidden">
        <p class="text-3xl text-white truncate">{{ $strings.HeaderMergeBooks }}</p>
      </div>
    </template>
    <div class="px-4 w-full text-sm py-6 rounded-lg bg-bg shadow-lg border border-black-300 overflow-y-auto overflow-x-hidden" style="max-height: 85vh">
      <div v-if="loading" class="flex justify-center py-12"><ui-loading-indicator /></div>
      <div v-else class="w-full px-2 sm:px-4">
        <p class="text-gray-200 mb-4">{{ $strings.MessageMergeBooksHelp }}</p>

        <ui-text-input-with-label v-model="title" :label="$strings.LabelTitle" class="mb-4" />

        <div class="flex items-center mb-2">
          <p class="font-semibold">{{ $strings.LabelOrder }}</p>
          <div class="grow" />
          <ui-btn small @click="sortByPath">{{ $strings.ButtonSortByFolder }}</ui-btn>
        </div>
        <div v-for="(item, index) in items" :key="item.id" class="flex items-center py-1.5 border-b border-white/10">
          <div class="w-8 text-center text-gray-300">{{ index + 1 }}</div>
          <div class="grow min-w-0 px-2">
            <p class="truncate text-gray-100">
              {{ item.media.metadata.title }}
              <span v-if="index === 0" class="text-xs text-success ml-1">({{ $strings.LabelKeepsProgress }})</span>
            </p>
            <p class="truncate text-xs text-gray-400">{{ item.relPath }}</p>
          </div>
          <div class="w-24 text-xs text-gray-300 text-right pr-2">{{ item.media.duration ? $elapsedPretty(item.media.duration) : '' }}</div>
          <button type="button" class="material-symbols text-xl px-1" :class="index === 0 ? 'text-gray-600' : 'text-gray-300 hover:text-white'" :disabled="index === 0" @click="move(index, -1)">arrow_upward</button>
          <button type="button" class="material-symbols text-xl px-1" :class="index === items.length - 1 ? 'text-gray-600' : 'text-gray-300 hover:text-white'" :disabled="index === items.length - 1" @click="move(index, 1)">arrow_downward</button>
        </div>

        <p v-if="validationError" class="text-error mt-3">{{ validationError }}</p>

        <div v-if="confirming" class="mt-4 p-3 rounded-sm border border-warning/60 bg-warning/10">
          <p class="text-gray-100 mb-3">{{ $getString('MessageConfirmMergeBooks', [items.length, title.trim()]) }}</p>
          <div class="flex items-center">
            <div class="grow" />
            <ui-btn class="mr-2" :disabled="processing" @click="confirming = false">{{ $strings.ButtonCancel }}</ui-btn>
            <ui-btn color="bg-warning" :disabled="processing" @click="doMerge()">{{ $strings.ButtonMoveFiles }}</ui-btn>
          </div>
        </div>
        <div v-else class="flex items-center mt-4">
          <div class="grow" />
          <ui-btn class="mr-2" @click="show = false">{{ $strings.ButtonCancel }}</ui-btn>
          <ui-btn color="bg-success" :disabled="!!validationError || processing" @click="submit">{{ $strings.ButtonMerge }}</ui-btn>
        </div>
      </div>
    </div>
  </modals-modal>
</template>

<script>
export default {
  props: {
    value: Boolean,
    libraryItemIds: {
      type: Array,
      default: () => []
    }
  },
  data() {
    return {
      loading: false,
      processing: false,
      confirming: false,
      items: [],
      title: ''
    }
  },
  watch: {
    show(val) {
      if (val) this.init()
    }
  },
  computed: {
    show: {
      get() {
        return this.value
      },
      set(val) {
        this.$emit('input', val)
      }
    },
    validationError() {
      if (this.items.length < 2) return this.$strings.MessageMergeNeedsTwoBooks
      if (this.items.some((i) => i.mediaType !== 'book')) return this.$strings.MessageMergeOnlyBooks
      if (this.items.some((i) => i.folderId !== this.items[0].folderId)) return this.$strings.MessageMergeSameFolder
      if (!this.title.trim()) return this.$strings.MessageMergeNeedsTitle
      return null
    }
  },
  methods: {
    move(index, dir) {
      const to = index + dir
      if (to < 0 || to >= this.items.length) return
      const items = [...this.items]
      ;[items[index], items[to]] = [items[to], items[index]]
      const titleWasFirst = this.title === this.items[0].media.metadata.title
      this.items = items
      if (titleWasFirst) this.title = this.items[0].media.metadata.title
    },
    sortByPath() {
      const titleWasFirst = this.title === this.items[0]?.media.metadata.title
      this.items = [...this.items].sort((a, b) => a.relPath.localeCompare(b.relPath, undefined, { numeric: true, sensitivity: 'base' }))
      if (titleWasFirst) this.title = this.items[0].media.metadata.title
    },
    async init() {
      this.confirming = false
      this.loading = true
      this.items = []
      try {
        const data = await this.$axios.$post('/api/items/batch/get', { libraryItemIds: this.libraryItemIds })
        this.items = data.libraryItems || []
        this.items.sort((a, b) => a.relPath.localeCompare(b.relPath, undefined, { numeric: true, sensitivity: 'base' }))
        this.title = this.items[0]?.media.metadata.title || ''
      } catch (error) {
        console.error('Failed to load items', error)
        this.$toast.error(this.$strings.ToastFailedToLoadData)
        this.show = false
      } finally {
        this.loading = false
      }
    },
    submit() {
      if (this.validationError) return
      this.confirming = true
    },
    async doMerge() {
      this.processing = true
      try {
        const result = await this.$axios.$post('/api/items/merge', {
          libraryItemIds: this.items.map((i) => i.id),
          title: this.title.trim()
        })
        this.$toast.success(this.$strings.ToastMergeBooksSuccess)
        this.show = false
        this.$emit('done', result)
      } catch (error) {
        console.error('Merge failed', error)
        this.$toast.error(error.response?.data || this.$strings.ToastMergeBooksFailed)
      } finally {
        this.processing = false
        this.confirming = false
      }
    }
  }
}
</script>
