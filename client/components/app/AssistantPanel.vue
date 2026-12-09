<template>
  <div v-if="isOpen" class="fixed top-0 right-0 h-full w-full md:w-[28rem] bg-bg border-l border-white/10 shadow-2xl z-60 flex flex-col text-sm" @keydown.esc="close">
    <div class="flex items-center h-14 px-3 border-b border-white/10 shrink-0">
      <span class="material-symbols text-xl text-yellow-400 mr-2">auto_awesome</span>
      <p class="text-base font-semibold grow">{{ $strings.HeaderAssistant }}</p>
      <ui-tooltip :text="$strings.ButtonNewConversation" direction="bottom">
        <button type="button" class="w-9 h-9 flex items-center justify-center text-gray-300 hover:text-white" :aria-label="$strings.ButtonNewConversation" @click="reset">
          <span class="material-symbols text-xl">add_comment</span>
        </button>
      </ui-tooltip>
      <button type="button" class="w-9 h-9 flex items-center justify-center text-gray-300 hover:text-white" :aria-label="$strings.ButtonClose" @click="close">
        <span class="material-symbols text-2xl">close</span>
      </button>
    </div>

    <div ref="scroller" class="grow overflow-y-auto px-3 py-3 space-y-3">
      <div v-if="!turns.length" class="text-gray-400 space-y-2">
        <p>{{ $strings.MessageAssistantIntro }}</p>
        <p class="text-xs">{{ contextLabel }}</p>
        <div class="flex flex-wrap gap-1 pt-1">
          <button v-for="ex in examples" :key="ex" type="button" class="px-2 py-1 rounded-full border border-white/20 text-xs text-gray-200 hover:bg-white/10" @click="useExample(ex)">{{ ex }}</button>
        </div>
      </div>

      <template v-for="(turn, i) in turns">
        <div v-if="turn.role === 'user'" :key="'u' + i" class="flex justify-end">
          <div class="bg-primary rounded-lg px-3 py-2 max-w-[85%] whitespace-pre-wrap break-words">{{ turn.text }}</div>
        </div>
        <div v-else :key="'a' + i" class="space-y-2">
          <p v-if="turn.toolsUsed && turn.toolsUsed.length" class="text-xs text-gray-500">{{ $getString('LabelAssistantLookedUp', [turn.toolsUsed.length]) }}</p>
          <div v-if="turn.text" class="whitespace-pre-wrap break-words text-gray-100">{{ turn.text }}</div>
          <div v-for="p in turn.proposals" :key="p.id" class="rounded-lg border border-white/15 bg-primary/40 p-3">
            <label v-if="turn.proposals.length > 1 && p.status !== 'applied'" class="flex items-start gap-2 font-semibold mb-1 cursor-pointer">
              <input v-model="p.selected" type="checkbox" class="mt-1 w-4 h-4 shrink-0 accent-green-600" :disabled="turn.batchApplying" />
              <span>{{ proposalTitle(p) }}</span>
            </label>
            <p v-else class="font-semibold mb-1">{{ proposalTitle(p) }}</p>
            <!-- Long file paths scroll sideways instead of being cut off -->
            <div v-if="['split', 'merge', 'collection', 'fileOrder', 'collectionUpdate', 'move'].includes(p.type)" class="overflow-x-auto pb-1">
              <!-- split -->
              <ol v-if="p.type === 'split'" class="list-decimal pl-5 space-y-0.5 text-gray-200 w-max min-w-full">
                <li v-for="(part, j) in p.parts" :key="j" class="whitespace-nowrap">
                  {{ part.title }}<span v-if="part.sequence" class="text-gray-400"> #{{ part.sequence }}</span>
                  <span class="text-gray-400 text-xs"> · {{ $getString('LabelNumFiles', [part.fileInos.length]) }}</span>
                  <template v-if="p.expanded">
                    <span v-for="f in part.files" :key="f" class="block text-xs text-gray-400 whitespace-nowrap">{{ f }}</span>
                  </template>
                </li>
              </ol>
              <!-- merge / collection -->
              <ol v-else-if="p.type === 'merge' || p.type === 'collection'" class="list-decimal pl-5 space-y-0.5 text-gray-200 w-max min-w-full">
                <li v-for="item in p.items" :key="item.id" class="whitespace-nowrap">
                  {{ item.title }}<span v-if="item.path" class="text-gray-400 text-xs"> · {{ item.path }}</span>
                </li>
              </ol>
              <!-- file order -->
              <ol v-else-if="p.type === 'fileOrder'" class="list-decimal pl-5 space-y-0.5 text-gray-200 text-xs w-max min-w-full">
                <li v-for="(f, j) in p.expanded ? p.files : p.files.slice(0, 8)" :key="j" class="whitespace-nowrap">
                  {{ f }}<span v-if="p.includedAgainFiles && p.includedAgainFiles.includes(f)" class="text-success"> · {{ $strings.LabelAssistantIncludedAgain }}</span>
                </li>
              </ol>
              <template v-if="p.type === 'fileOrder' && p.excludedFiles && p.excludedFiles.length">
                <p class="text-xs text-gray-400 mt-1">{{ $strings.LabelAssistantExcluded }}</p>
                <span v-for="f in p.excludedFiles" :key="'x' + f" class="block text-xs text-warning whitespace-nowrap pl-5">{{ f }}</span>
              </template>
              <!-- move -->
              <div v-if="p.type === 'move'" class="w-max min-w-full text-xs">
                <p class="whitespace-nowrap text-gray-400">{{ p.fromPath }}</p>
                <p class="whitespace-nowrap text-gray-200"><span class="material-symbols text-sm align-middle">arrow_downward</span></p>
                <p class="whitespace-nowrap text-gray-100">{{ p.toPath }}</p>
              </div>
              <!-- collection change -->
              <template v-if="p.type === 'collectionUpdate'">
                <p v-if="p.name" class="text-gray-200">
                  <span class="text-gray-400">{{ $strings.LabelName }}:</span> {{ p.name }}
                </p>
                <p v-if="p.description !== undefined" class="text-gray-200 whitespace-normal break-words">
                  <span class="text-gray-400">{{ $strings.LabelDescription }}:</span> {{ p.description || '-' }}
                </p>
                <ol v-if="p.items" class="list-decimal pl-5 space-y-0.5 text-gray-200 w-max min-w-full">
                  <li v-for="item in p.items" :key="item.id" class="whitespace-nowrap">
                    {{ item.title }}<span v-if="item.isNew" class="text-success text-xs"> · {{ $strings.LabelAssistantAdded }}</span>
                  </li>
                </ol>
                <template v-if="p.removed && p.removed.length">
                  <p class="text-xs text-gray-400 mt-1">{{ $strings.LabelAssistantRemoved }}</p>
                  <span v-for="item in p.removed" :key="'r' + item.id" class="block text-xs text-warning line-through whitespace-nowrap pl-5">{{ item.title }}</span>
                </template>
              </template>
            </div>
            <!-- cover -->
            <div v-else-if="p.type === 'cover'" class="flex items-start gap-3">
              <img v-if="p.url" :src="p.url" class="w-24 rounded-sm bg-black/30" referrerpolicy="no-referrer" alt="" />
              <p class="text-xs text-gray-300 break-all">{{ p.fileName || p.url }}</p>
            </div>
            <!-- metadata -->
            <ul v-else class="space-y-0.5 text-gray-200 break-words">
              <li v-for="row in metadataRows(p)" :key="row.label">
                <span class="text-gray-400">{{ row.label }}:</span> {{ row.value }}
              </li>
            </ul>
            <button v-if="canExpand(p)" type="button" class="text-xs text-gray-400 hover:text-white mt-1" @click="$set(p, 'expanded', !p.expanded)">{{ p.expanded ? $strings.LabelShowLess : $strings.LabelShowMore }}</button>

            <p v-if="p.error" class="text-error text-xs mt-2">{{ p.error }}</p>
            <div class="flex items-center justify-end mt-2 gap-2">
              <template v-if="p.status === 'applied'">
                <span class="text-success text-xs flex items-center"><span class="material-symbols text-base mr-1">check</span>{{ $strings.LabelApplied }}</span>
                <nuxt-link v-if="p.resultItemId" :to="`/item/${p.resultItemId}`" class="text-xs underline text-gray-300 hover:text-white">{{ $strings.ButtonOpenBook }}</nuxt-link>
              </template>
              <template v-else-if="p.status === 'confirm'">
                <span class="text-xs text-warning grow">{{ $strings.MessageAssistantMovesFiles }}</span>
                <ui-btn small @click="$set(p, 'status', null)">{{ $strings.ButtonCancel }}</ui-btn>
                <ui-btn small color="bg-warning" @click="apply(p)">{{ $strings.ButtonMoveFiles }}</ui-btn>
              </template>
              <ui-btn v-else small color="bg-success" :loading="p.status === 'applying'" :disabled="sending || turn.batchApplying" @click="applyClick(p)">{{ $strings.ButtonApply }}</ui-btn>
            </div>
          </div>
          <!-- Several proposals: apply the checked ones in one go -->
          <div v-if="pendingProposals(turn).length > 1" class="sticky bottom-0 rounded-lg border border-white/15 bg-bg p-3 flex flex-wrap items-center justify-end gap-2">
            <template v-if="turn.batchConfirm">
              <span class="text-xs text-warning grow">{{ $strings.MessageAssistantMovesFiles }}</span>
              <ui-btn small @click="$set(turn, 'batchConfirm', false)">{{ $strings.ButtonCancel }}</ui-btn>
              <ui-btn small color="bg-warning" @click="applySelected(turn)">{{ $strings.ButtonMoveFiles }}</ui-btn>
            </template>
            <template v-else>
              <button type="button" class="text-xs text-gray-300 hover:text-white underline grow text-left" :disabled="turn.batchApplying" @click="toggleAll(turn)">
                {{ selectedProposals(turn).length === pendingProposals(turn).length ? $strings.LabelDeselectAll : $strings.LabelSelectAll }}
              </button>
              <ui-btn small color="bg-success" :loading="turn.batchApplying" :disabled="sending || isApplyingOne(turn) || !selectedProposals(turn).length" @click="applySelectedClick(turn)">{{ $getString('ButtonAssistantApplySelected', [selectedProposals(turn).length]) }}</ui-btn>
            </template>
          </div>
        </div>
      </template>

      <div v-if="sending" class="flex items-center text-gray-400">
        <widgets-loading-spinner class="mr-2" />
        <span>{{ $strings.MessageAssistantThinking }}</span>
        <span v-if="progressTools.length" class="ml-2 text-xs text-gray-500">{{ $getString('LabelAssistantLookedUp', [progressTools.length]) }}</span>
      </div>
      <p v-if="error" class="text-error whitespace-pre-wrap break-words">{{ error }}</p>
    </div>

    <form class="border-t border-white/10 p-3 shrink-0" @submit.prevent="send">
      <p v-if="turns.length" class="text-xs text-gray-500 pb-1 truncate">{{ contextLabel }}</p>
      <div class="flex items-end gap-2">
        <textarea ref="input" v-model="input" rows="2" :disabled="sending" :placeholder="$strings.PlaceholderAssistantInput" class="grow resize-none rounded-sm bg-primary text-gray-100 border border-gray-600 px-3 py-2 outline-hidden focus:border-gray-400" @keydown.enter.exact.prevent="send" />
        <ui-btn type="submit" :disabled="sending || !input.trim()" class="h-10">{{ $strings.ButtonSend }}</ui-btn>
      </div>
    </form>
  </div>
</template>

<script>
import { visibleItems } from '@/plugins/visibleItems'
export default {
  data() {
    return {
      isOpen: false,
      bookshelfTotal: null,
      input: '',
      history: [],
      turns: [],
      notes: [],
      sending: false,
      progressTools: [],
      error: null
    }
  },
  computed: {
    currentLibraryId() {
      return this.$store.state.libraries.currentLibraryId
    },
    currentLibraryName() {
      return this.$store.getters['libraries/getCurrentLibraryName']
    },
    currentItemId() {
      if (this.$route.name && this.$route.name.startsWith('item-id')) return this.$route.params.id
      return null
    },
    playingItemId() {
      // The book in the player counts as "this book" when no book page is open
      const item = this.$store.state.streamLibraryItem
      return item && item.mediaType === 'book' ? item.id : null
    },
    contextItemId() {
      return this.currentItemId || this.playingItemId
    },
    contextPage() {
      // A series, collection or author page: its books are "these books"
      const name = this.$route.name || ''
      const id = this.$route.params.id
      if (!id) return null
      if (name === 'library-library-series-id') return { type: 'series', id }
      if (name === 'collection-id') return { type: 'collection', id }
      if (name === 'author-id') return { type: 'author', id }
      if (name === 'playlist-id') return { type: 'playlist', id }
      return null
    },
    bookshelfView() {
      // The library bookshelf: its filter, sort and total, so "these books" can mean the whole filtered list
      if ((this.$route.name || '') !== 'library-library-bookshelf-id' || this.$route.params.id) return null
      const setting = (key) => this.$store.getters['user/getUserSetting'](key)
      return {
        filterBy: setting('filterBy') || 'all',
        orderBy: setting('orderBy') || null,
        orderDesc: !!setting('orderDesc'),
        collapseSeries: !!setting('collapseSeries'),
        total: typeof this.bookshelfTotal === 'number' ? this.bookshelfTotal : null
      }
    },
    selectedItemIds() {
      return (this.$store.state.globals.selectedMediaItems || []).map((i) => i.id)
    },
    contextLabel() {
      if (this.selectedItemIds.length) return this.$getString('LabelAssistantContextSelected', [this.selectedItemIds.length])
      if (this.currentItemId) return this.$strings.LabelAssistantContextItem
      if (this.contextPage) return this.$strings[`LabelAssistantContextPage${this.contextPage.type[0].toUpperCase()}${this.contextPage.type.slice(1)}`]
      if (this.playingItemId) return this.$strings.LabelAssistantContextPlaying
      if ((this.$route.name || '').startsWith('library-library')) return this.$strings.LabelAssistantContextScreen
      return this.$getString('LabelAssistantContextLibrary', [this.currentLibraryName || ''])
    },
    examples() {
      if (this.selectedItemIds.length > 1) return [this.$strings.MessageAssistantExampleMergeSelected, this.$strings.MessageAssistantExampleCollection]
      if (this.contextPage) return [this.$strings.MessageAssistantExampleFixTitles, this.$strings.MessageAssistantExampleSeriesNumbers]
      if (this.contextItemId) return [this.$strings.MessageAssistantExampleSplit, this.$strings.MessageAssistantExampleOrder]
      return [this.$strings.MessageAssistantExampleMergeSeries, this.$strings.MessageAssistantExampleCollectionSeries]
    }
  },
  methods: {
    setBookshelfTotal(total) {
      this.bookshelfTotal = total
    },
    open() {
      this.isOpen = true
      this.$nextTick(() => this.$refs.input?.focus())
    },
    close() {
      this.isOpen = false
    },
    toggle() {
      if (this.isOpen) this.close()
      else this.open()
    },
    reset() {
      if (this.sending) return
      this.history = []
      this.turns = []
      this.notes = []
      this.error = null
      this.input = ''
      this.$nextTick(() => this.$refs.input?.focus())
    },
    useExample(text) {
      this.input = text
      this.$nextTick(() => this.$refs.input?.focus())
    },
    scrollToBottom() {
      this.$nextTick(() => {
        const el = this.$refs.scroller
        if (el) el.scrollTop = el.scrollHeight
      })
    },
    async send() {
      const text = this.input.trim()
      if (!text || this.sending) return
      this.error = null
      // Tell the model about proposals the user applied since the last message
      const content = this.notes.length ? `${this.notes.join('\n')}\n\n${text}` : text
      const messages = [...this.history, { role: 'user', content }]
      this.turns.push({ role: 'user', text })
      this.input = ''
      this.sending = true
      this.scrollToBottom()
      try {
        const { jobId } = await this.$axios.$post('/api/assistant/chat', {
          messages,
          context: {
            libraryId: this.currentLibraryId,
            libraryItemId: this.contextItemId,
            itemIsPlaying: !this.currentItemId && !!this.playingItemId,
            selectedItemIds: this.selectedItemIds,
            page: this.currentItemId ? null : this.contextPage,
            visibleItems: this.currentItemId || this.contextPage ? [] : visibleItems(),
            bookshelf: this.currentItemId ? null : this.bookshelfView
          }
        })
        const result = await this.waitForJob(jobId)
        this.history = result.messages
        this.notes = []
        const toolsUsed = []
        for (const m of result.newMessages || []) {
          if (m.role === 'assistant' && m.tool_calls) toolsUsed.push(...m.tool_calls.map((tc) => tc.function.name).filter((n) => !n.startsWith('propose_')))
        }
        this.turns.push({
          role: 'assistant',
          text: result.reply,
          toolsUsed,
          batchApplying: false,
          batchConfirm: false,
          proposals: (result.proposals || []).map((p) => ({ ...p, status: null, error: null, expanded: false, resultItemId: null, selected: true }))
        })
      } catch (error) {
        console.error('Assistant request failed', error)
        this.error = this.errorText(error)
        // Let the user edit and resend
        this.turns.pop()
        this.input = text
      }
      this.sending = false
      this.progressTools = []
      this.scrollToBottom()
    },
    /**
     * The server runs the chat in the background (so proxy timeouts can't cut it off); poll until it's done.
     * A few failed polls in a row (network blips, proxy restarts) are retried before giving up.
     */
    async waitForJob(jobId) {
      let failures = 0
      while (true) {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        let status
        try {
          status = await this.$axios.$get(`/api/assistant/chat/${jobId}`)
          failures = 0
        } catch (error) {
          if (error.response?.status === 404 || ++failures >= 5) throw error
          continue
        }
        if (status.status === 'running') {
          this.progressTools = (status.tools || []).filter((n) => !n.startsWith('propose_'))
        } else if (status.status === 'error') {
          throw new Error(status.error)
        } else {
          return status.result
        }
      }
    },
    /** A readable message for a failed request; proxies answer timeouts and outages with HTML pages. */
    errorText(error) {
      const data = error.response?.data
      if (typeof data === 'string' && data.trim() && !data.trim().startsWith('<')) return data
      if (error.response) return this.$getString('MessageAssistantRequestFailed', [error.response.status])
      return error.message
    },
    proposalTitle(p) {
      switch (p.type) {
        case 'split':
          return this.$getString('LabelAssistantProposalSplit', [p.itemTitle, p.parts.length])
        case 'merge':
          return this.$getString('LabelAssistantProposalMerge', [p.items.length, p.title])
        case 'fileOrder':
          return this.$getString('LabelAssistantProposalOrder', [p.itemTitle])
        case 'collection':
          return p.collectionId ? this.$getString('LabelAssistantProposalAddToCollection', [p.items.length, p.name]) : this.$getString('LabelAssistantProposalCollection', [p.name])
        case 'metadata':
          return this.$getString('LabelAssistantProposalMetadata', [p.itemTitle])
        case 'collectionUpdate':
          return this.$getString('LabelAssistantProposalCollectionUpdate', [p.collectionName])
        case 'move':
          return this.$getString('LabelAssistantProposalMove', [p.itemTitle])
        case 'cover':
          return this.$getString('LabelAssistantProposalCover', [p.itemTitle])
      }
      return p.type
    },
    canExpand(p) {
      return p.type === 'split' || (p.type === 'fileOrder' && p.files.length > 8)
    },
    metadataRows(p) {
      const m = p.metadata
      const rows = []
      if (m.title !== undefined) rows.push({ label: this.$strings.LabelTitle, value: m.title })
      if (m.subtitle !== undefined) rows.push({ label: this.$strings.LabelSubtitle, value: m.subtitle || '-' })
      if (m.authors) rows.push({ label: this.$strings.LabelAuthors, value: m.authors.map((a) => a.name).join(', ') || '-' })
      if (m.series) rows.push({ label: this.$strings.LabelSeries, value: m.series.map((s) => (s.sequence ? `${s.name} #${s.sequence}` : s.name)).join(', ') || '-' })
      if (m.narrators) rows.push({ label: this.$strings.LabelNarrators, value: m.narrators.join(', ') || '-' })
      if (m.genres) rows.push({ label: this.$strings.LabelGenres, value: m.genres.join(', ') || '-' })
      if (p.tags) rows.push({ label: this.$strings.LabelTags, value: p.tags.join(', ') || '-' })
      if (m.publisher !== undefined) rows.push({ label: this.$strings.LabelPublisher, value: m.publisher || '-' })
      if (m.publishedYear !== undefined) rows.push({ label: this.$strings.LabelPublishYear, value: m.publishedYear || '-' })
      if (m.language !== undefined) rows.push({ label: this.$strings.LabelLanguage, value: m.language || '-' })
      if (m.isbn !== undefined) rows.push({ label: 'ISBN', value: m.isbn || '-' })
      if (m.asin !== undefined) rows.push({ label: 'ASIN', value: m.asin || '-' })
      if (m.explicit !== undefined) rows.push({ label: this.$strings.LabelExplicit, value: m.explicit ? this.$strings.ButtonYes : this.$strings.LabelAssistantNo })
      if (m.abridged !== undefined) rows.push({ label: this.$strings.LabelAbridged, value: m.abridged ? this.$strings.ButtonYes : this.$strings.LabelAssistantNo })
      if (m.description !== undefined)
        rows.push({
          label: this.$strings.LabelDescription,
          value: m.description
            ? m.description
                .replace(/<[^>]*>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
            : '-'
        })
      return rows
    },
    pendingProposals(turn) {
      return (turn.proposals || []).filter((p) => p.status !== 'applied')
    },
    selectedProposals(turn) {
      // A proposal being applied on its own right now must not be sent twice
      return this.pendingProposals(turn).filter((p) => p.selected && p.status !== 'applying')
    },
    isApplyingOne(turn) {
      return (turn.proposals || []).some((p) => p.status === 'applying')
    },
    toggleAll(turn) {
      const select = this.selectedProposals(turn).length !== this.pendingProposals(turn).length
      this.pendingProposals(turn).forEach((p) => (p.selected = select))
    },
    applySelectedClick(turn) {
      if (this.selectedProposals(turn).some((p) => ['split', 'merge', 'move'].includes(p.type))) {
        turn.batchConfirm = true
        return
      }
      this.applySelected(turn)
    },
    /** Apply the checked proposals one after another, in the order the assistant gave them. A failed one doesn't stop the rest. */
    async applySelected(turn) {
      turn.batchConfirm = false
      turn.batchApplying = true
      const selected = this.selectedProposals(turn)
      let applied = 0
      for (const p of selected) {
        if (await this.apply(p, true)) applied++
      }
      turn.batchApplying = false
      if (applied === selected.length) this.$toast.success(this.$getString('ToastAssistantAppliedCount', [applied]))
      else this.$toast.error(this.$getString('ToastAssistantAppliedSome', [applied, selected.length]))
    },
    applyClick(p) {
      if (['split', 'merge', 'move'].includes(p.type)) {
        this.$set(p, 'status', 'confirm')
        return
      }
      this.apply(p)
    },
    /** @returns {Promise<boolean>} whether it was applied */
    async apply(p, quiet = false) {
      if (p.status === 'applying' || p.status === 'applied') return p.status === 'applied'
      p.status = 'applying'
      p.error = null
      try {
        let note = ''
        if (p.type === 'split') {
          const result = await this.$axios.$post(`/api/items/${p.libraryItemId}/split`, { parts: p.parts.map(({ title, sequence, fileInos }) => ({ title, sequence, fileInos })) }, { timeout: 0 })
          p.resultItemId = p.libraryItemId
          note = `split done, the books now have ids ${result.libraryItemIds.join(', ')}`
        } else if (p.type === 'merge') {
          const result = await this.$axios.$post('/api/items/merge', { libraryItemIds: p.libraryItemIds, title: p.title }, { timeout: 0 })
          p.resultItemId = result.libraryItemId
          note = `merge done, the merged book has id ${result.libraryItemId}; the ids ${result.removedLibraryItemIds.join(', ')} no longer exist`
        } else if (p.type === 'fileOrder') {
          await this.$axios.$patch(`/api/items/${p.libraryItemId}/${p.fileKind === 'ebook' ? 'ebook' : 'tracks'}`, { orderedFileData: p.orderedFileData })
          p.resultItemId = p.libraryItemId
          note = 'the new file order is saved'
        } else if (p.type === 'collection') {
          let collection
          if (p.collectionId) collection = await this.$axios.$post(`/api/collections/${p.collectionId}/batch/add`, { books: p.libraryItemIds })
          else collection = await this.$axios.$post('/api/collections', { libraryId: p.libraryId, name: p.name, books: p.libraryItemIds })
          note = `the collection "${p.name}" (id ${collection.id}) is saved`
        } else if (p.type === 'move') {
          const result = await this.$axios.$post(`/api/items/${p.libraryItemId}/move`, { relPath: p.toPath }, { timeout: 0 })
          p.resultItemId = p.libraryItemId
          note = `move done, the book is now in "${result.relPath}"`
        } else if (p.type === 'collectionUpdate') {
          if (p.removeIds && p.removeIds.length) await this.$axios.$post(`/api/collections/${p.collectionId}/batch/remove`, { books: p.removeIds })
          if (p.addIds && p.addIds.length) await this.$axios.$post(`/api/collections/${p.collectionId}/batch/add`, { books: p.addIds })
          const update = {}
          if (p.name) update.name = p.name
          if (p.description !== undefined) update.description = p.description
          if (p.libraryItemIds) update.books = p.libraryItemIds
          if (Object.keys(update).length) await this.$axios.$patch(`/api/collections/${p.collectionId}`, update)
          note = `the collection "${p.name || p.collectionName}" is updated`
        } else if (p.type === 'cover') {
          if (p.url) await this.$axios.$post(`/api/items/${p.libraryItemId}/cover`, { url: p.url })
          else await this.$axios.$patch(`/api/items/${p.libraryItemId}/cover`, { cover: p.coverPath })
          p.resultItemId = p.libraryItemId
          note = 'the cover is saved'
        } else if (p.type === 'metadata') {
          await this.$axios.$patch(`/api/items/${p.libraryItemId}/media`, p.tags ? { metadata: p.metadata, tags: p.tags } : { metadata: p.metadata })
          p.resultItemId = p.libraryItemId
          note = 'the details are saved'
        }
        p.status = 'applied'
        // Merged or split books may no longer exist; don't keep them selected
        if (p.type === 'merge' || p.type === 'split') this.$store.commit('globals/resetSelectedMediaItems')
        this.notes.push(`[The user applied proposal ${p.id} (${p.type}): ${note}.]`)
        if (!quiet) this.$toast.success(this.$strings.ToastAssistantApplied)
        return true
      } catch (error) {
        console.error('Failed to apply proposal', error)
        p.status = null
        p.error = this.errorText(error)
        this.notes.push(`[The user tried to apply proposal ${p.id} (${p.type}) but it failed: ${p.error}]`)
        return false
      }
    }
  },
  mounted() {
    this.$eventBus.$on('toggle-assistant', this.toggle)
    this.$eventBus.$on('bookshelf-total-entities', this.setBookshelfTotal)
  },
  beforeDestroy() {
    this.$eventBus.$off('toggle-assistant', this.toggle)
    this.$eventBus.$off('bookshelf-total-entities', this.setBookshelfTotal)
  }
}
</script>
