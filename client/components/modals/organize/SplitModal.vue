<template>
  <modals-modal ref="modal" v-model="show" name="split-book" :width="960" :height="'unset'" :processing="processing" persistent>
    <template #outer>
      <div class="absolute top-0 left-0 p-5 w-2/3 overflow-hidden">
        <p class="text-3xl text-white truncate">{{ $strings.HeaderSplitBook }}</p>
      </div>
    </template>
    <div class="px-4 w-full text-sm py-6 rounded-lg bg-bg shadow-lg border border-black-300 overflow-y-auto overflow-x-hidden" style="max-height: 85vh">
      <div v-if="loading" class="flex justify-center py-12"><ui-loading-indicator /></div>
      <div v-else class="w-full px-2 sm:px-4">
        <p class="text-gray-200 mb-4">{{ $strings.MessageSplitBookHelp }}</p>

        <!-- Parts -->
        <div class="mb-4">
          <div v-for="(part, index) in parts" :key="part.key" class="flex items-end mb-2">
            <div class="w-8 h-9 flex items-center justify-center rounded-sm mr-2 font-semibold text-white" :style="{ backgroundColor: partColor(index) }">{{ index + 1 }}</div>
            <ui-text-input-with-label v-model="part.title" :label="index === 0 ? $strings.LabelTitle : ''" class="grow mr-2" />
            <ui-text-input-with-label v-model="part.sequence" :label="index === 0 ? $strings.LabelSequence : ''" class="w-28 mr-2" />
            <div class="w-24 text-xs text-gray-300 h-9 flex items-center">{{ partSummary(index) }}</div>
            <ui-icon-btn icon="delete" :size="9" bg-color="bg-error" :disabled="parts.length <= 2" @click="removePart(index)" />
          </div>
          <div class="flex flex-wrap items-center mt-3">
            <ui-btn small class="mr-2 mb-1" @click="addPart">{{ $strings.ButtonAddBook }}</ui-btn>
            <ui-btn small class="mr-2 mb-1" @click="guessParts('album')">{{ $strings.ButtonGroupByAlbumTag }}</ui-btn>
            <ui-btn small class="mr-2 mb-1" @click="guessParts('folder')">{{ $strings.ButtonGroupByFolder }}</ui-btn>
            <ui-btn small class="mr-2 mb-1" @click="guessParts('file')">{{ $strings.ButtonOneBookPerFile }}</ui-btn>
          </div>
        </div>

        <!-- Files -->
        <table class="w-full text-left border-collapse">
          <tr class="text-xs text-gray-300 border-b border-white/10">
            <th class="py-1 px-1 w-6"></th>
            <th class="py-1 px-1">{{ $strings.LabelFilename }}</th>
            <th class="py-1 px-1 hidden md:table-cell">{{ $strings.LabelAlbum }}</th>
            <th class="py-1 px-1 w-20 hidden sm:table-cell">{{ $strings.LabelDuration }}</th>
            <th class="py-1 px-1 w-48">{{ $strings.LabelBook }}</th>
            <th class="py-1 px-1 w-8"></th>
          </tr>
          <tr v-for="(file, index) in files" :key="file.ino" class="border-b border-white/5">
            <td class="px-1"><div class="w-2 h-6 rounded-sm" :style="{ backgroundColor: file.part >= 0 ? partColor(file.part) : 'transparent' }" /></td>
            <td class="py-1 px-1 break-all">
              <span class="material-symbols text-sm align-middle mr-1 text-gray-400">{{ file.icon }}</span>
              <span :class="file.isMedia ? 'text-gray-100' : 'text-gray-400'">{{ file.relPath }}</span>
            </td>
            <td class="py-1 px-1 text-xs text-gray-300 hidden md:table-cell">{{ file.album }}</td>
            <td class="py-1 px-1 text-xs text-gray-300 hidden sm:table-cell">{{ file.duration ? $secondsToTimestamp(file.duration) : '' }}</td>
            <td class="py-1 px-1">
              <select v-model.number="file.part" class="w-full bg-primary border border-gray-600 rounded-sm px-1 py-1 text-sm">
                <option v-if="!file.isMedia" :value="-1">{{ $strings.LabelLeaveInFolder }}</option>
                <option v-for="(part, pi) in parts" :key="part.key" :value="pi">{{ pi + 1 }}. {{ part.title || '…' }}</option>
              </select>
            </td>
            <td class="px-1">
              <ui-tooltip v-if="file.isMedia && index > 0" :text="$strings.ButtonStartNewBookHere" direction="left">
                <button type="button" class="material-symbols text-lg text-gray-300 hover:text-white" @click="startNewBookAt(index)">content_cut</button>
              </ui-tooltip>
            </td>
          </tr>
        </table>

        <p v-if="validationError" class="text-error mt-3">{{ validationError }}</p>

        <div v-if="confirming" class="mt-4 p-3 rounded-sm border border-warning/60 bg-warning/10">
          <p class="text-gray-100 mb-3">{{ $getString('MessageConfirmSplitBook', [libraryItem.media.metadata.title, parts.length]) }}</p>
          <div class="flex items-center">
            <div class="grow" />
            <ui-btn class="mr-2" :disabled="processing" @click="confirming = false">{{ $strings.ButtonCancel }}</ui-btn>
            <ui-btn color="bg-warning" :disabled="processing" @click="doSplit()">{{ $strings.ButtonMoveFiles }}</ui-btn>
          </div>
        </div>
        <div v-else class="flex items-center mt-4">
          <div class="grow" />
          <ui-btn class="mr-2" @click="show = false">{{ $strings.ButtonCancel }}</ui-btn>
          <ui-btn color="bg-success" :disabled="!!validationError || processing" @click="submit">{{ $strings.ButtonSplit }}</ui-btn>
        </div>
      </div>
    </div>
  </modals-modal>
</template>

<script>
const COLORS = ['#2563eb', '#16a34a', '#d97706', '#9333ea', '#dc2626', '#0891b2', '#ca8a04', '#db2777', '#4f46e5', '#65a30d']

export default {
  props: {
    value: Boolean,
    libraryItemId: String
  },
  data() {
    return {
      loading: false,
      processing: false,
      confirming: false,
      libraryItem: null,
      files: [],
      parts: [],
      nextKey: 1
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
      if (this.parts.length < 2) return this.$strings.MessageSplitNeedsTwoBooks
      for (let i = 0; i < this.parts.length; i++) {
        if (!this.parts[i].title.trim()) return this.$getString('MessageSplitBookNeedsTitle', [i + 1])
        if (!this.files.some((f) => f.isMedia && f.part === i)) return this.$getString('MessageSplitBookHasNoFiles', [i + 1])
      }
      return null
    }
  },
  methods: {
    partColor(index) {
      return COLORS[index % COLORS.length]
    },
    partSummary(index) {
      const media = this.files.filter((f) => f.isMedia && f.part === index)
      const duration = media.reduce((sum, f) => sum + (f.duration || 0), 0)
      return `${media.length} · ${duration ? this.$elapsedPretty(duration) : ''}`
    },
    newPart(title = '', sequence = '') {
      return { key: this.nextKey++, title, sequence }
    },
    addPart() {
      const n = this.parts.length + 1
      this.parts.push(this.newPart(`${this.libraryItem?.media?.metadata?.title || ''} ${n}`.trim(), ''))
    },
    removePart(index) {
      if (this.parts.length <= 2) return
      this.parts.splice(index, 1)
      this.files.forEach((f) => {
        if (f.part === index) f.part = Math.max(0, index - 1)
        else if (f.part > index) f.part--
      })
    },
    startNewBookAt(fileIndex) {
      // This file and the following files of the same book go to a new book inserted after it
      const from = this.files[fileIndex].part
      const insertAt = from + 1
      const baseTitle = this.libraryItem?.media?.metadata?.title || ''
      this.parts.splice(insertAt, 0, this.newPart(`${baseTitle} ${insertAt + 1}`.trim(), ''))
      this.files.forEach((f, i) => {
        if (f.part >= insertAt) f.part++
        if (i >= fileIndex && f.part === from) f.part = insertAt
      })
      this.renumberDefaultTitles()
    },
    renumberDefaultTitles() {
      const baseTitle = this.libraryItem?.media?.metadata?.title || ''
      const re = new RegExp(`^${baseTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\d+$`)
      this.parts.forEach((p, i) => {
        if (re.test(p.title)) p.title = `${baseTitle} ${i + 1}`
      })
    },
    guessParts(mode) {
      const media = this.files.filter((f) => f.isMedia)
      let keyOf
      if (mode === 'album') keyOf = (f) => f.album || ''
      else if (mode === 'folder') keyOf = (f) => (f.relPath.includes('/') ? f.relPath.split('/').slice(0, -1).join('/') : '')
      else keyOf = (f) => f.ino

      const groups = []
      const byKey = new Map()
      for (const f of media) {
        const key = keyOf(f)
        if (!byKey.has(key)) {
          byKey.set(key, groups.length)
          let title = key
          if (mode === 'file') title = f.relPath.split('/').pop().replace(/\.[^.]+$/, '')
          else if (mode === 'folder') title = key.split('/').pop()
          groups.push(title)
        }
        f.part = byKey.get(key)
      }
      if (groups.length < 2) {
        this.$toast.info(this.$strings.ToastSplitNothingToGroup)
        media.forEach((f) => (f.part = 0))
        if (this.parts.length < 2) this.parts = [this.newPart(this.libraryItem.media.metadata.title), this.newPart('')]
        return
      }
      const baseTitle = this.libraryItem?.media?.metadata?.title || ''
      this.parts = groups.map((title, i) => this.newPart(title || `${baseTitle} ${i + 1}`, ''))
      this.files.forEach((f) => {
        if (!f.isMedia) f.part = -1
      })
    },
    async init() {
      this.confirming = false
      this.loading = true
      this.parts = []
      this.files = []
      try {
        // originalFiles=1: the library files, not a selected file version
        this.libraryItem = await this.$axios.$get(`/api/items/${this.libraryItemId}?expanded=1&originalFiles=1`)
      } catch (error) {
        console.error('Failed to load item', error)
        this.$toast.error(this.$strings.ToastFailedToLoadData)
        this.show = false
        return
      } finally {
        this.loading = false
      }
      const audioFiles = this.libraryItem.media.audioFiles || []
      const audioByIno = new Map(audioFiles.map((af) => [af.ino, af]))
      const files = []
      for (const af of audioFiles) {
        files.push({ ino: af.ino, relPath: af.metadata.relPath, album: af.metaTags?.tagAlbum || '', duration: af.duration, isMedia: true, icon: 'audio_file', part: 0 })
      }
      for (const lf of this.libraryItem.libraryFiles || []) {
        if (audioByIno.has(lf.ino)) continue
        const isMedia = lf.fileType === 'ebook' || lf.fileType === 'audio'
        files.push({ ino: lf.ino, relPath: lf.metadata.relPath, album: '', duration: 0, isMedia, icon: lf.fileType === 'ebook' ? 'menu_book' : lf.fileType === 'image' ? 'image' : 'description', part: isMedia ? 0 : -1 })
      }
      this.files = files

      // Start from album tags or subfolders when they tell books apart, else two empty books
      const albums = new Set(files.filter((f) => f.isMedia).map((f) => f.album))
      const folders = new Set(files.filter((f) => f.isMedia).map((f) => f.relPath.split('/').slice(0, -1).join('/')))
      if (albums.size > 1) this.guessParts('album')
      else if (folders.size > 1) this.guessParts('folder')
      else {
        const title = this.libraryItem.media.metadata.title
        this.parts = [this.newPart(`${title} 1`), this.newPart(`${title} 2`)]
      }
    },
    submit() {
      if (this.validationError) return
      this.confirming = true
    },
    buildParts() {
      return this.parts.map((p, i) => ({
        title: p.title.trim(),
        sequence: p.sequence.trim() || undefined,
        fileInos: this.files.filter((f) => f.part === i).map((f) => f.ino)
      }))
    },
    async doSplit() {
      const parts = this.buildParts()
      this.processing = true
      try {
        const result = await this.$axios.$post(`/api/items/${this.libraryItemId}/split`, { parts })
        this.$toast.success(this.$getString('ToastSplitBookSuccess', [result.libraryItemIds.length]))
        this.show = false
        this.$emit('done', result)
      } catch (error) {
        console.error('Split failed', error)
        this.$toast.error(error.response?.data || this.$strings.ToastSplitBookFailed)
      } finally {
        this.processing = false
        this.confirming = false
      }
    }
  }
}
</script>
