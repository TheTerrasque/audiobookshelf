/* global fetch, AbortSignal */
const Logger = require('../Logger')
const Database = require('../Database')
const libraryItemsBookFilters = require('./queries/libraryItemsBookFilters')
const BookFinder = require('../finders/BookFinder')
const os = require('os')
const Path = require('path')
const fs = require('../libs/fsExtra')
const { downloadImageFile } = require('./fileUtils')
const { resizeImage } = require('./ffmpegHelpers')
const itemOrganizer = require('./itemOrganizer')

/**
 * Fork: AI assistant for organizing the library.
 *
 * Talks to any OpenAI-compatible chat completions endpoint (llama.cpp, llama-swap, Ollama,
 * vLLM, LM Studio, OpenAI, ...). The model can look things up with read-only tools. Changes
 * are never made here: the model "proposes" them, and the client shows each proposal with an
 * Apply button that calls the normal API endpoints.
 */

const MAX_STEPS = 16
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000
const MAX_FILES_LISTED = 400
/** Images shown to a vision model are scaled to this width (JPEG) to keep the token count reasonable */
const IMAGE_WIDTH = 768
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

class AssistantError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

function isConfigured(settings = Database.serverSettings) {
  return !!(settings?.assistantEndpoint && settings?.assistantModel)
}

function chatCompletionsUrl(endpoint) {
  const base = endpoint.trim().replace(/\/+$/, '')
  if (/\/chat\/completions$/.test(base)) return base
  return `${base}/chat/completions`
}

function modelsUrl(endpoint) {
  const base = endpoint
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/, '')
  return `${base}/models`
}

function requestHeaders(settings) {
  const headers = { 'Content-Type': 'application/json' }
  if (settings.assistantApiKey) headers.Authorization = `Bearer ${settings.assistantApiKey}`
  return headers
}

async function readError(response) {
  let text = ''
  try {
    text = await response.text()
  } catch {}
  return `${response.status} ${response.statusText}${text ? `: ${text.slice(0, 300)}` : ''}`
}

/**
 * List the models the endpoint offers (GET /models).
 * @returns {Promise<string[]>}
 */
async function listModels(settings = Database.serverSettings) {
  if (!settings?.assistantEndpoint) throw new AssistantError('No endpoint is set')
  let response
  try {
    response = await fetch(modelsUrl(settings.assistantEndpoint), { headers: requestHeaders(settings), signal: AbortSignal.timeout(20000) })
  } catch (error) {
    throw new AssistantError(`Could not reach the endpoint: ${error.message}`, 502)
  }
  if (!response.ok) throw new AssistantError(`The endpoint answered ${await readError(response)}`, 502)
  const json = await response.json().catch(() => null)
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : []
  return list.map((m) => (typeof m === 'string' ? m : m?.id || m?.name)).filter(Boolean)
}

async function callModel(settings, messages, tools) {
  const body = {
    model: settings.assistantModel,
    messages,
    tools,
    tool_choice: 'auto'
  }
  let response
  try {
    response = await fetch(chatCompletionsUrl(settings.assistantEndpoint), {
      method: 'POST',
      headers: requestHeaders(settings),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
  } catch (error) {
    throw new AssistantError(`Could not reach the assistant endpoint: ${error.message}`, 502)
  }
  if (!response.ok) throw new AssistantError(`The assistant endpoint answered ${await readError(response)}`, 502)
  const json = await response.json().catch(() => null)
  const message = json?.choices?.[0]?.message
  if (!message) throw new AssistantError('The assistant endpoint returned no message', 502)
  return message
}

/** Remove <think>...</think> blocks that some local reasoning models put in the content */
function stripThinking(text) {
  if (typeof text !== 'string') return text
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
}

// ---------------------------------------------------------------------------
// Library data in a compact form for the model

function summarizeItem(itemJson) {
  const media = itemJson.media || {}
  const metadata = media.metadata || {}
  return {
    id: itemJson.id,
    title: metadata.title,
    subtitle: metadata.subtitle || undefined,
    authors: (metadata.authors || []).map((a) => a.name),
    series: (metadata.series || []).map((s) => ({ name: s.name, sequence: s.sequence || null })),
    path: itemJson.relPath,
    isFile: itemJson.isFile || undefined,
    numAudioFiles: (media.audioFiles || []).length,
    numEbookFiles: (itemJson.libraryFiles || []).filter((f) => f.fileType === 'ebook').length,
    durationSeconds: Math.round(media.duration || (media.audioFiles || []).reduce((t, af) => t + (af.duration || 0), 0))
  }
}

function itemDetails(itemJson) {
  const summary = summarizeItem(itemJson)
  const media = itemJson.media || {}
  const audioFiles = [...(media.audioFiles || [])].sort((a, b) => (a.exclude ? 1e9 : a.index) - (b.exclude ? 1e9 : b.index))
  const ebookFiles = (itemJson.libraryFiles || []).filter((f) => f.fileType === 'ebook')
  const otherFiles = (itemJson.libraryFiles || []).filter((f) => f.fileType !== 'ebook' && f.fileType !== 'audio')
  const metadata = media.metadata || {}
  const details = {
    ...summary,
    narrators: metadata.narrators?.length ? metadata.narrators : undefined,
    genres: metadata.genres?.length ? metadata.genres : undefined,
    tags: media.tags?.length ? media.tags : undefined,
    publishedYear: metadata.publishedYear || undefined,
    publisher: metadata.publisher || undefined,
    language: metadata.language || undefined,
    isbn: metadata.isbn || undefined,
    asin: metadata.asin || undefined,
    explicit: metadata.explicit || undefined,
    abridged: metadata.abridged || undefined,
    description: metadata.description ? truncate(stripHtml(metadata.description), 600) : undefined,
    hasCover: !!media.coverPath,
    imageFiles: (itemJson.libraryFiles || []).filter((f) => f.fileType === 'image').map((f) => ({ ino: f.ino, path: f.metadata?.relPath })),
    libraryId: itemJson.libraryId,
    folderId: itemJson.folderId,
    audioFiles: audioFiles.slice(0, MAX_FILES_LISTED).map((af) => {
      const tags = af.metaTags || {}
      return {
        ino: af.ino,
        trackOrder: af.exclude ? null : af.index,
        excluded: af.exclude || undefined,
        path: af.metadata?.relPath,
        durationSeconds: Math.round(af.duration || 0),
        tagAlbum: tags.tagAlbum || undefined,
        tagTitle: tags.tagTitle || undefined,
        tagTrack: tags.tagTrack || undefined,
        tagDisc: tags.tagDisc || undefined
      }
    }),
    ebookFiles: ebookFiles.map((f) => ({ ino: f.ino, path: f.metadata?.relPath })),
    otherFiles: otherFiles.filter((f) => f.fileType !== 'image').slice(0, 50).map((f) => f.metadata?.relPath)
  }
  if (audioFiles.length > MAX_FILES_LISTED) details.note = `Only the first ${MAX_FILES_LISTED} of ${audioFiles.length} audio files are listed`
  return details
}

function stripHtml(text) {
  return String(text)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function truncate(text, max) {
  return text.length > max ? text.slice(0, max) + '…' : text
}

async function loadItem(user, libraryItemId) {
  if (typeof libraryItemId !== 'string' || !libraryItemId) throw new AssistantError('libraryItemId is required')
  const libraryItem = await Database.libraryItemModel.getExpandedById(libraryItemId)
  if (!libraryItem || !user.checkCanAccessLibraryItem(libraryItem)) throw new AssistantError(`No library item with id "${libraryItemId}"`)
  return libraryItem
}

const PAGE_TYPES = ['series', 'collection', 'author', 'playlist']
const MAX_PAGE_BOOKS = 100

/**
 * The books shown on the series, collection or author page the user has open.
 *
 * @returns {Promise<{type:string, name:string, books:{id:string, title:string, sequence?:string, path:string}[], more:number}|null>}
 */
async function pageBooks(user, page) {
  if (!page || !PAGE_TYPES.includes(page.type) || typeof page.id !== 'string' || !page.id) return null
  let name = null
  let bookIds = []
  const sequences = new Map()
  if (page.type === 'series') {
    const series = await Database.seriesModel.findByPk(page.id)
    if (!series) return null
    name = series.name
    const links = await Database.bookSeriesModel.findAll({ where: { seriesId: series.id } })
    for (const link of links) sequences.set(link.bookId, link.sequence || null)
    bookIds = links.map((l) => l.bookId)
  } else if (page.type === 'author') {
    const author = await Database.authorModel.findByPk(page.id)
    if (!author) return null
    name = author.name
    bookIds = (await Database.bookAuthorModel.findAll({ where: { authorId: author.id } })).map((l) => l.bookId)
  } else if (page.type === 'playlist') {
    const playlist = await Database.playlistModel.findByPk(page.id)
    if (!playlist || playlist.userId !== user.id) return null
    name = playlist.name
    const links = await Database.playlistMediaItemModel.findAll({ where: { playlistId: playlist.id, mediaItemType: 'book' }, order: [['order', 'ASC']] })
    bookIds = links.map((l) => l.mediaItemId)
  } else {
    const collection = await Database.collectionModel.findByPk(page.id)
    if (!collection) return null
    name = collection.name
    const links = await Database.collectionBookModel.findAll({ where: { collectionId: collection.id }, order: [['order', 'ASC']] })
    bookIds = links.map((l) => l.bookId)
  }
  if (!bookIds.length) return { type: page.type, name, books: [], more: 0 }

  const items = (await Database.libraryItemModel.findAllExpandedWhere({ mediaId: bookIds })).filter((li) => user.checkCanAccessLibraryItem(li))
  const position = (li) => bookIds.indexOf(li.mediaId)
  if (page.type === 'series') {
    items.sort((a, b) => String(sequences.get(a.mediaId) ?? '').localeCompare(String(sequences.get(b.mediaId) ?? ''), undefined, { numeric: true }) || position(a) - position(b))
  } else if (page.type === 'collection' || page.type === 'playlist') {
    items.sort((a, b) => position(a) - position(b))
  } else {
    items.sort((a, b) => (a.media.title || '').localeCompare(b.media.title || ''))
  }
  const books = items.slice(0, MAX_PAGE_BOOKS).map((li) => {
    const book = { id: li.id, title: li.media.title, path: li.relPath }
    if (page.type === 'series') book.sequence = sequences.get(li.mediaId) || undefined
    return book
  })
  return { type: page.type, name, books, more: Math.max(0, items.length - books.length) }
}

/**
 * The books whose cards are on screen, in screen order (sent by the panel).
 *
 * @param {{id:string, seriesName?:string}[]} visible
 * @returns {Promise<{id:string, title:string, series?:string, path:string, shownAs?:string}[]>}
 */
async function visibleBooks(user, visible) {
  if (!Array.isArray(visible)) return []
  const entries = visible.filter((v) => v && typeof v.id === 'string').slice(0, MAX_PAGE_BOOKS)
  if (!entries.length) return []
  const items = (await Database.libraryItemModel.findAllExpandedWhere({ id: entries.map((e) => e.id) })).filter((li) => li.isBook && user.checkCanAccessLibraryItem(li))
  const byId = new Map(items.map((li) => [li.id, li]))
  return entries
    .filter((e) => byId.has(e.id))
    .map((e) => {
      const li = byId.get(e.id)
      const series = (li.media.series || [])[0]
      const book = { id: li.id, title: li.media.title, path: li.relPath }
      if (series) book.series = series.bookSeries?.sequence ? `${series.name} #${series.bookSeries.sequence}` : series.name
      if (typeof e.seriesName === 'string') book.shownAs = `in the collapsed series card "${e.seriesName.slice(0, 200)}"`
      return book
    })
}

const FILTER_NAMES = {
  genres: 'genre',
  tags: 'tag',
  narrators: 'narrator',
  publishers: 'publisher',
  languages: 'language',
  publishedDecades: 'published in the decade',
  tracks: 'number of audio files',
  ebooks: 'ebook',
  missing: 'missing',
  progress: 'progress',
  explicit: 'explicit',
  abridged: 'abridged',
  recent: 'recent',
  issues: 'has issues',
  'feed-open': 'has an open RSS feed',
  'share-open': 'has an open share'
}

/**
 * Describe the library bookshelf the user has open: filter, sort and how many books it shows.
 *
 * @param {{filterBy?:string, orderBy?:string, orderDesc?:boolean, collapseSeries?:boolean, total?:number}} view
 * @returns {Promise<string|null>}
 */
async function describeBookshelf(view) {
  if (!view || typeof view !== 'object') return null
  const parts = []
  const filterBy = typeof view.filterBy === 'string' ? view.filterBy.slice(0, 500) : 'all'
  if (filterBy && filterBy !== 'all') {
    const [group, ...rest] = filterBy.split('.')
    let value = rest.join('.')
    try {
      value = value ? Buffer.from(decodeURIComponent(value), 'base64').toString() : ''
    } catch {
      value = ''
    }
    let text
    if (group === 'series' && value === 'no-series') text = 'books not in a series'
    else if (group === 'series' && value) {
      const series = await Database.seriesModel.findByPk(value).catch(() => null)
      text = series ? `series "${series.name}" (series id ${series.id})` : 'a series'
    } else if (group === 'authors' && value) {
      const author = await Database.authorModel.findByPk(value).catch(() => null)
      text = author ? `author "${author.name}" (author id ${author.id})` : 'an author'
    } else if (FILTER_NAMES[group]) {
      text = value ? `${FILTER_NAMES[group]} "${value.slice(0, 200)}"` : FILTER_NAMES[group]
    } else {
      text = `${String(group).slice(0, 50)}${value ? ` "${value.slice(0, 200)}"` : ''}`
    }
    parts.push(`filtered by ${text}`)
  } else {
    parts.push('not filtered')
  }
  if (typeof view.orderBy === 'string' && view.orderBy) parts.push(`sorted by ${view.orderBy.replace(/^media\.metadata\./, '').replace(/^media\./, '').slice(0, 80)}${view.orderDesc ? ' (descending)' : ''}`)
  if (view.collapseSeries) parts.push('with series collapsed into one card each')
  const total = Number.isInteger(view.total) && view.total >= 0 ? view.total : null
  return `The user has the library bookshelf open, ${parts.join(', ')}${total !== null ? `, showing ${total} ${view.collapseSeries ? 'card(s)' : 'book(s)'} in all` : ''}.`
}

async function getLibrary(user, libraryId) {
  const library = libraryId ? await Database.libraryModel.findByPk(libraryId) : null
  if (!library || !user.checkCanAccessLibrary(library.id)) throw new AssistantError(`No library with id "${libraryId}"`)
  return library
}

// ---------------------------------------------------------------------------
// Tools

const TOOLS = [
  {
    name: 'search_library',
    description: 'Search books in a library by title, series, author, narrator or tag. Returns matching books and series (with the books in each series).',
    parameters: {
      type: 'object',
      properties: {
        libraryId: { type: 'string', description: 'Library to search. Defaults to the current library.' },
        query: { type: 'string', description: 'Text to search for' }
      },
      required: ['query']
    }
  },
  {
    name: 'list_items_in_folder',
    description: 'List the books whose folder path starts with a prefix, sorted by path. Use it to find books that sit next to each other on disk, for example chapters of one book spread over several folders.',
    parameters: {
      type: 'object',
      properties: {
        libraryId: { type: 'string', description: 'Defaults to the current library.' },
        pathPrefix: { type: 'string', description: 'Start of the folder path relative to the library folder, for example "Author/Book". Empty lists everything.' },
        limit: { type: 'integer', description: 'At most this many items (default 100, max 300)' }
      },
      required: ['pathPrefix']
    }
  },
  {
    name: 'get_item',
    description: 'Get a book with all its files: each audio file has an ino (file id), current track order, path, duration and tags; ebook files are listed in their current reading order with ino and path. Call this before proposing a split or a new file order.',
    parameters: {
      type: 'object',
      properties: { libraryItemId: { type: 'string' } },
      required: ['libraryItemId']
    }
  },
  {
    name: 'list_collections',
    description: 'List the collections in a library, with the books in each.',
    parameters: {
      type: 'object',
      properties: { libraryId: { type: 'string', description: 'Defaults to the current library.' } }
    }
  },
  {
    name: 'propose_split',
    description: 'Propose splitting one book into several books. Each part becomes its own book in a new subfolder. Every audio and ebook file of the book must be in exactly one part. The first part keeps the original book record and its listening progress. The user must approve it.',
    parameters: {
      type: 'object',
      properties: {
        libraryItemId: { type: 'string' },
        parts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              sequence: { type: 'string', description: 'Number in the series, if any' },
              fileInos: { type: 'array', items: { type: 'string' }, description: 'inos of the files in this part, in reading order' }
            },
            required: ['title', 'fileInos']
          }
        }
      },
      required: ['libraryItemId', 'parts']
    }
  },
  {
    name: 'propose_merge',
    description: 'Propose merging several books into one. Their files are moved into "Disc 1", "Disc 2", ... subfolders of one folder, in the given order. The first book keeps its record and listening progress; the others are removed. All books must be in the same library folder. The user must approve it.',
    parameters: {
      type: 'object',
      properties: {
        libraryItemIds: { type: 'array', items: { type: 'string' }, description: 'Books in reading order' },
        title: { type: 'string', description: 'Title of the merged book' }
      },
      required: ['libraryItemIds', 'title']
    }
  },
  {
    name: 'propose_file_order',
    description: 'Propose a new order for the files of one book: either its audio files (playback order) or its ebook files (reading order, for books with several ebook files such as comic volumes). Give only audio inos or only ebook inos, and list every one of that kind (for audio, every file that is not excluded), in the new order. For audio you can also leave files out of playback (ads, duplicates, samples) with excludeInos, or bring an excluded file back by listing it in orderedInos. Files are not moved or deleted. The user must approve it.',
    parameters: {
      type: 'object',
      properties: {
        libraryItemId: { type: 'string' },
        orderedInos: { type: 'array', items: { type: 'string' } },
        excludeInos: { type: 'array', items: { type: 'string' }, description: 'Audio files to leave out of playback' }
      },
      required: ['libraryItemId', 'orderedInos']
    }
  },
  {
    name: 'search_online_metadata',
    description: 'Look a book up in an online metadata provider (the same search as the Match tab). Returns candidates with title, authors, narrators, series, year, publisher, description, genres, ISBN/ASIN and a cover image URL. Use it to fill in missing details or find a cover, then propose the changes.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        author: { type: 'string' },
        provider: { type: 'string', description: 'Provider such as google, audible, audible.uk, openlibrary, itunes, fantlab. Defaults to the library\'s provider.' },
        libraryItemId: { type: 'string', description: 'Book being looked up; sets the default provider from its library' }
      },
      required: ['title']
    }
  },
  {
    name: 'view_image',
    description: 'Look at an image: the current cover of a book (libraryItemId only), an image file in its folder (libraryItemId and imageIno), or an image URL such as a coverUrl from search_online_metadata. Use it to check that a cover matches the book, is not a placeholder, or to compare candidate covers.',
    parameters: {
      type: 'object',
      properties: {
        libraryItemId: { type: 'string' },
        imageIno: { type: 'string' },
        url: { type: 'string' }
      }
    }
  },
  {
    name: 'propose_collection',
    description: 'Propose creating a collection with the given books, or adding books to an existing collection. The user must approve it.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name for a new collection' },
        collectionId: { type: 'string', description: 'Add to this existing collection instead of creating one' },
        libraryItemIds: { type: 'array', items: { type: 'string' }, description: 'Books in the order they should appear' }
      },
      required: ['libraryItemIds']
    }
  },
  {
    name: 'propose_collection_update',
    description: 'Propose changing an existing collection: rename it, change its description, or set its books (the full list in the new order; books left out are removed from the collection, new ones are added). Only the fields given are changed. The user must approve it.',
    parameters: {
      type: 'object',
      properties: {
        collectionId: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        libraryItemIds: { type: 'array', items: { type: 'string' }, description: 'All books the collection should hold, in order' }
      },
      required: ['collectionId']
    }
  },
  {
    name: 'propose_move',
    description: 'Propose moving one book to another folder in the same library folder, for example "Author/Series/01 - Title". The whole book folder moves (a single-file book gets a folder of its own). The new folder must not exist yet. Folders left empty are removed. The book keeps its progress, collections and details. The user must approve it.',
    parameters: {
      type: 'object',
      properties: {
        libraryItemId: { type: 'string' },
        newPath: { type: 'string', description: 'New folder path relative to the library folder, with / between folders' }
      },
      required: ['libraryItemId', 'newPath']
    }
  },
  {
    name: 'propose_cover',
    description: 'Propose a new cover for one book: an image file already in the book folder (imageIno from get_item) or an image URL (for example from search_online_metadata). The user sees the image before applying.',
    parameters: {
      type: 'object',
      properties: {
        libraryItemId: { type: 'string' },
        imageIno: { type: 'string' },
        url: { type: 'string' }
      },
      required: ['libraryItemId']
    }
  },
  {
    name: 'propose_metadata',
    description: 'Propose changing the details of one book. Only the fields given are changed; list fields (authors, narrators, series, genres, tags) replace the current lists, and an empty string clears a text field. The user must approve it.',
    parameters: {
      type: 'object',
      properties: {
        libraryItemId: { type: 'string' },
        title: { type: 'string' },
        subtitle: { type: 'string' },
        authors: { type: 'array', items: { type: 'string' } },
        narrators: { type: 'array', items: { type: 'string' } },
        genres: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        description: { type: 'string', description: 'Plain text or simple HTML' },
        publisher: { type: 'string' },
        publishedYear: { type: 'string' },
        language: { type: 'string' },
        isbn: { type: 'string' },
        asin: { type: 'string' },
        explicit: { type: 'boolean' },
        abridged: { type: 'boolean' },
        series: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, sequence: { type: 'string' } },
            required: ['name']
          }
        }
      },
      required: ['libraryItemId']
    }
  }
]

/** Tools offered to the model; view_image only when the admin has said the model can see images */
function toolDefinitions(settings) {
  return TOOLS.filter((t) => t.name !== 'view_image' || settings?.assistantVision).map((t) => ({ type: 'function', function: t }))
}

/**
 * Load an image, scale it down and return it as a JPEG data URL.
 * URLs go through the same download (with its SSRF filter and image content type check) as cover downloads.
 *
 * @param {string} source file path or http(s) URL
 * @returns {Promise<string>}
 */
async function imageDataUrl(source) {
  const tmpDir = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-assistant-'))
  try {
    let input = source
    if (/^https?:\/\//i.test(source)) {
      input = Path.join(tmpDir, 'download')
      await downloadImageFile(source, input).catch((error) => {
        throw new AssistantError(`Could not download the image: ${error.message}`)
      })
    }
    const stat = await fs.stat(input).catch(() => null)
    if (!stat) throw new AssistantError('The image file was not found')
    if (stat.size > MAX_IMAGE_BYTES) throw new AssistantError('The image is too large')
    const output = Path.join(tmpDir, 'image.jpg')
    if (!(await resizeImage(input, output, IMAGE_WIDTH, null))) throw new AssistantError('Could not read the image')
    const data = await fs.readFile(output)
    return `data:image/jpeg;base64,${data.toString('base64')}`
  } finally {
    await fs.remove(tmpDir).catch(() => {})
  }
}

/** Replace images in messages with a short note: they are only sent to the model once, not stored in the browser's history */
function withoutImages(messages) {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m
    const text = m.content.filter((part) => part.type === 'text').map((part) => part.text)
    return { ...m, content: [...text, '(The image was shown here. Call view_image again to look at it again.)'].join('\n') }
  })
}

function stringArray(value, name) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v)) throw new AssistantError(`${name} must be a list of strings`)
  return value
}

/**
 * @param {Object} ctx
 * @param {import('../models/User')} ctx.user
 * @param {{libraryId?:string}} ctx.context
 */
const toolHandlers = {
  async search_library({ user, context }, args) {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) throw new AssistantError('query is required')
    const library = await getLibrary(user, args.libraryId || context.libraryId)
    if (!library.isBook) throw new AssistantError('Only book libraries are supported')
    const results = await libraryItemsBookFilters.search(user, library, query, 25, 0)
    return {
      books: results.book.map((m) => summarizeItem(m.libraryItem)),
      series: results.series.map((s) => ({
        name: s.series.name,
        books: s.books.map((b) => ({ id: b.id, title: b.media?.metadata?.title, path: b.relPath }))
      })),
      authors: (results.authors || []).map((a) => ({ name: a.name, numBooks: a.numBooks }))
    }
  },

  async list_items_in_folder({ user, context }, args) {
    const library = await getLibrary(user, args.libraryId || context.libraryId)
    const prefix = typeof args.pathPrefix === 'string' ? args.pathPrefix.replace(/^\/+/, '') : ''
    const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 300)
    const { Op } = require('sequelize')
    const where = { libraryId: library.id, mediaType: 'book' }
    if (prefix) where.relPath = { [Op.startsWith]: prefix }
    const items = await Database.libraryItemModel.findAllExpandedWhere(where)
    const visible = items.filter((li) => user.checkCanAccessLibraryItem(li))
    visible.sort((a, b) => a.relPath.localeCompare(b.relPath, undefined, { numeric: true, sensitivity: 'base' }))
    return {
      total: visible.length,
      items: visible.slice(0, limit).map((li) => summarizeItem(li.toOldJSONExpanded()))
    }
  },

  async get_item({ user }, args) {
    const libraryItem = await loadItem(user, args.libraryItemId)
    return itemDetails(libraryItem.toOldJSONExpanded())
  },

  async list_collections({ user, context }, args) {
    const library = await getLibrary(user, args.libraryId || context.libraryId)
    const collections = await Database.collectionModel.getOldCollectionsJsonExpanded(user, library.id)
    return collections.map((c) => ({
      id: c.id,
      name: c.name,
      books: (c.books || []).map((b) => ({ id: b.id, title: b.media?.metadata?.title }))
    }))
  },

  async search_online_metadata({ user, context }, args) {
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    if (!title) throw new AssistantError('title is required')
    const author = typeof args.author === 'string' ? args.author.trim() : ''
    let provider = typeof args.provider === 'string' && /^[a-z0-9.\-]+$/i.test(args.provider) ? args.provider : null
    if (!provider) {
      let libraryId = context.libraryId
      if (typeof args.libraryItemId === 'string') libraryId = (await loadItem(user, args.libraryItemId)).libraryId
      const library = libraryId ? await Database.libraryModel.findByPk(libraryId) : null
      provider = library?.provider || 'google'
    }
    let results
    try {
      results = await BookFinder.search(null, provider, title, author)
    } catch (error) {
      throw new AssistantError(`The ${provider} search failed: ${error.message}`)
    }
    const list = (v) => (Array.isArray(v) ? v : typeof v === 'string' && v ? v.split(/,\s*/) : undefined)
    return {
      provider,
      results: (results || []).slice(0, 5).map((r) => ({
        title: r.title,
        subtitle: r.subtitle || undefined,
        authors: list(r.author),
        narrators: list(r.narrator),
        series: Array.isArray(r.series) ? r.series.map((sr) => ({ name: sr.series || sr.name, sequence: sr.sequence || null })) : undefined,
        publishedYear: r.publishedYear || undefined,
        publisher: r.publisher || undefined,
        language: r.language || undefined,
        genres: list(r.genres),
        isbn: r.isbn || undefined,
        asin: r.asin || undefined,
        durationMinutes: r.duration || undefined,
        description: r.description ? truncate(stripHtml(r.description), 800) : undefined,
        coverUrl: r.cover || undefined
      }))
    }
  },

  async view_image({ user }, args) {
    if (typeof args.url === 'string' && args.url.trim()) {
      const url = args.url.trim()
      if (!/^https?:\/\/\S+$/i.test(url)) throw new AssistantError('url must be an http(s) URL')
      return { image: await imageDataUrl(url), label: url }
    }
    const libraryItem = await loadItem(user, args.libraryItemId)
    if (typeof args.imageIno === 'string' && args.imageIno) {
      const file = libraryItem.libraryFiles.find((lf) => lf.ino === args.imageIno && lf.fileType === 'image')
      if (!file) throw new AssistantError(`"${args.imageIno}" is not an image file of this book`)
      return { image: await imageDataUrl(file.metadata.path), label: `${file.metadata.relPath} in "${libraryItem.media.title}"` }
    }
    if (!libraryItem.media.coverPath) throw new AssistantError(`"${libraryItem.media.title}" has no cover`)
    return { image: await imageDataUrl(libraryItem.media.coverPath), label: `the cover of "${libraryItem.media.title}"` }
  },

  async propose_split({ user }, args) {
    const libraryItem = await loadItem(user, args.libraryItemId)
    const item = libraryItem.toOldJSONExpanded()
    if (!libraryItem.isBook) throw new AssistantError('Only books can be split')
    if (libraryItem.isFile) throw new AssistantError('This book is a single file and cannot be split')
    const parts = Array.isArray(args.parts) ? args.parts : []
    if (parts.length < 2) throw new AssistantError('A split needs at least 2 parts')
    const audioInos = (item.media.audioFiles || []).map((af) => af.ino)
    const ebookInos = (item.libraryFiles || []).filter((f) => f.fileType === 'ebook').map((f) => f.ino)
    const allInos = new Set((item.libraryFiles || []).map((f) => f.ino))
    const seen = new Set()
    const cleanParts = parts.map((part, i) => {
      const title = typeof part?.title === 'string' ? part.title.trim() : ''
      if (!title) throw new AssistantError(`Part ${i + 1} has no title`)
      const fileInos = stringArray(part.fileInos, `parts[${i}].fileInos`)
      if (!fileInos.length) throw new AssistantError(`Part ${i + 1} has no files`)
      for (const ino of fileInos) {
        if (!allInos.has(ino)) throw new AssistantError(`File ino "${ino}" is not in this book`)
        if (seen.has(ino)) throw new AssistantError(`File ino "${ino}" is in more than one part`)
        seen.add(ino)
      }
      const sequence = part.sequence != null && String(part.sequence).trim() ? String(part.sequence).trim() : undefined
      return { title, sequence, fileInos }
    })
    const missing = [...audioInos, ...ebookInos].filter((ino) => !seen.has(ino))
    if (missing.length) throw new AssistantError(`These audio or ebook files are not in any part: ${missing.join(', ')}`)

    const fileName = (ino) => {
      const f = item.libraryFiles.find((lf) => lf.ino === ino)
      return f ? f.metadata.relPath : ino
    }
    return {
      type: 'split',
      libraryItemId: item.id,
      itemTitle: item.media.metadata.title,
      parts: cleanParts.map((p) => ({ ...p, files: p.fileInos.map(fileName) }))
    }
  },

  async propose_merge({ user }, args) {
    const ids = stringArray(args.libraryItemIds, 'libraryItemIds')
    if (ids.length < 2) throw new AssistantError('A merge needs at least 2 books')
    if (new Set(ids).size !== ids.length) throw new AssistantError('libraryItemIds has duplicates')
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    if (!title) throw new AssistantError('title is required')
    const items = []
    for (const id of ids) {
      const li = await loadItem(user, id)
      if (!li.isBook) throw new AssistantError(`"${id}" is not a book`)
      items.push(li)
    }
    if (new Set(items.map((li) => li.libraryFolderId)).size > 1) throw new AssistantError('All books must be in the same library folder')
    return {
      type: 'merge',
      title,
      libraryItemIds: ids,
      items: items.map((li) => ({ id: li.id, title: li.media.title, path: li.relPath }))
    }
  },

  async propose_file_order({ user }, args) {
    const libraryItem = await loadItem(user, args.libraryItemId)
    if (!libraryItem.isBook) throw new AssistantError('Only books have a file order')
    const orderedInos = stringArray(args.orderedInos, 'orderedInos')
    const audioFiles = libraryItem.media.audioFiles || []
    const included = audioFiles.filter((af) => !af.exclude)
    if (new Set(orderedInos).size !== orderedInos.length) throw new AssistantError('orderedInos has duplicates')
    const ebookFiles = libraryItem.libraryFiles.filter((lf) => lf.fileType === 'ebook')
    if (orderedInos.length && orderedInos.every((ino) => ebookFiles.some((lf) => lf.ino === ino))) {
      const missingEbooks = ebookFiles.filter((lf) => !orderedInos.includes(lf.ino))
      if (missingEbooks.length) throw new AssistantError(`Every ebook file must be listed. Missing: ${missingEbooks.map((lf) => lf.ino).join(', ')}`)
      return {
        type: 'fileOrder',
        fileKind: 'ebook',
        libraryItemId: libraryItem.id,
        itemTitle: libraryItem.media.title,
        orderedFileData: orderedInos.map((ino) => ({ ino })),
        files: orderedInos.map((ino) => ebookFiles.find((lf) => lf.ino === ino).metadata?.relPath || ino)
      }
    }
    const excludeInos = args.excludeInos === undefined ? [] : stringArray(args.excludeInos, 'excludeInos')
    const isAudio = (ino) => audioFiles.some((af) => af.ino === ino)
    const unknown = [...orderedInos, ...excludeInos].filter((ino) => !isAudio(ino))
    if (unknown.length) throw new AssistantError(`These inos are not audio files of this book: ${unknown.join(', ')}. To order ebook files, give only ebook inos.`)
    if (orderedInos.some((ino) => excludeInos.includes(ino))) throw new AssistantError('A file cannot be both in orderedInos and excludeInos')
    if (!orderedInos.length) throw new AssistantError('At least one audio file must stay in playback')
    // Files not mentioned keep their state: excluded ones stay excluded, included ones must be listed
    const missing = included.filter((af) => !orderedInos.includes(af.ino) && !excludeInos.includes(af.ino))
    if (missing.length) throw new AssistantError(`Every included audio file must be in orderedInos or excludeInos. Missing: ${missing.map((af) => af.ino).join(', ')}`)
    const excluded = audioFiles.filter((af) => excludeInos.includes(af.ino) || (af.exclude && !orderedInos.includes(af.ino)))
    const fileName = (ino) => audioFiles.find((af) => af.ino === ino)?.metadata?.relPath || ino
    return {
      type: 'fileOrder',
      fileKind: 'audio',
      libraryItemId: libraryItem.id,
      itemTitle: libraryItem.media.title,
      orderedFileData: [...orderedInos.map((ino) => ({ ino, exclude: false })), ...excluded.map((af) => ({ ino: af.ino, exclude: true }))],
      files: orderedInos.map(fileName),
      // Only files whose state changes, so the card shows what is new
      excludedFiles: excludeInos.filter((ino) => !audioFiles.find((af) => af.ino === ino).exclude).map(fileName),
      includedAgainFiles: orderedInos.filter((ino) => audioFiles.find((af) => af.ino === ino).exclude).map(fileName)
    }
  },

  async propose_collection({ user, context }, args) {
    const ids = stringArray(args.libraryItemIds, 'libraryItemIds')
    if (!ids.length) throw new AssistantError('libraryItemIds is empty')
    const items = []
    for (const id of ids) {
      const li = await loadItem(user, id)
      if (!li.isBook) throw new AssistantError(`"${id}" is not a book`)
      items.push(li)
    }
    const libraryId = items[0].libraryId
    if (items.some((li) => li.libraryId !== libraryId)) throw new AssistantError('All books must be in the same library')
    let collection = null
    if (args.collectionId) {
      collection = await Database.collectionModel.findByPk(args.collectionId)
      if (!collection || collection.libraryId !== libraryId) throw new AssistantError(`No collection with id "${args.collectionId}" in this library`)
    }
    const name = typeof args.name === 'string' ? args.name.trim() : ''
    if (!collection && !name) throw new AssistantError('Give a name for a new collection, or a collectionId')
    return {
      type: 'collection',
      libraryId,
      collectionId: collection?.id || null,
      name: collection ? collection.name : name,
      libraryItemIds: ids,
      items: items.map((li) => ({ id: li.id, title: li.media.title }))
    }
  },

  async propose_collection_update({ user }, args) {
    const collection = typeof args.collectionId === 'string' ? await Database.collectionModel.findByPk(args.collectionId) : null
    if (!collection || !user.checkCanAccessLibrary(collection.libraryId)) throw new AssistantError(`No collection with id "${args.collectionId}"`)
    const expanded = await collection.getOldJsonExpanded(user)
    const currentIds = (expanded?.books || []).map((b) => b.id)
    const change = { type: 'collectionUpdate', collectionId: collection.id, collectionName: collection.name }
    if (typeof args.name === 'string' && args.name.trim() && args.name.trim() !== collection.name) change.name = args.name.trim()
    if (typeof args.description === 'string' && args.description.trim() !== (collection.description || '')) change.description = args.description.trim() || null
    if (args.libraryItemIds !== undefined) {
      const ids = stringArray(args.libraryItemIds, 'libraryItemIds')
      if (new Set(ids).size !== ids.length) throw new AssistantError('libraryItemIds has duplicates')
      const items = []
      for (const id of ids) {
        const li = await loadItem(user, id)
        if (!li.isBook || li.libraryId !== collection.libraryId) throw new AssistantError(`"${id}" is not a book in the collection's library`)
        items.push(li)
      }
      const sameBooks = ids.length === currentIds.length && ids.every((id, i) => id === currentIds[i])
      if (!sameBooks) {
        change.libraryItemIds = ids
        change.items = items.map((li) => ({ id: li.id, title: li.media.title, isNew: !currentIds.includes(li.id) }))
        change.addIds = ids.filter((id) => !currentIds.includes(id))
        change.removeIds = currentIds.filter((id) => !ids.includes(id))
        change.removed = (expanded.books || []).filter((b) => change.removeIds.includes(b.id)).map((b) => ({ id: b.id, title: b.media?.metadata?.title }))
      }
    }
    if (!change.name && change.description === undefined && !change.libraryItemIds) throw new AssistantError('Nothing to change')
    return change
  },

  async propose_move({ user }, args) {
    const libraryItem = await loadItem(user, args.libraryItemId)
    let plan
    try {
      plan = await itemOrganizer.planMove(libraryItem, args.newPath)
    } catch (error) {
      if (error instanceof itemOrganizer.OrganizeError) throw new AssistantError(error.message)
      throw error
    }
    if (plan.unchanged) throw new AssistantError('The book is already in that folder')
    return {
      type: 'move',
      libraryItemId: libraryItem.id,
      itemTitle: libraryItem.media.title,
      fromPath: plan.oldRelPath,
      toPath: plan.relPath,
      isFile: libraryItem.isFile || undefined
    }
  },

  async propose_cover({ user }, args) {
    const libraryItem = await loadItem(user, args.libraryItemId)
    if (!libraryItem.isBook) throw new AssistantError('Only books are supported')
    const proposal = { type: 'cover', libraryItemId: libraryItem.id, itemTitle: libraryItem.media.title }
    if (typeof args.imageIno === 'string' && args.imageIno) {
      const file = libraryItem.libraryFiles.find((lf) => lf.ino === args.imageIno && lf.fileType === 'image')
      if (!file) throw new AssistantError(`"${args.imageIno}" is not an image file of this book`)
      proposal.coverPath = file.metadata.path
      proposal.fileName = file.metadata.relPath
    } else if (typeof args.url === 'string' && /^https?:\/\/\S+$/i.test(args.url.trim())) {
      proposal.url = args.url.trim()
    } else {
      throw new AssistantError('Give an imageIno from get_item or an http(s) image url')
    }
    return proposal
  },

  async propose_metadata({ user }, args) {
    const libraryItem = await loadItem(user, args.libraryItemId)
    if (!libraryItem.isBook) throw new AssistantError('Only books are supported')
    const metadata = {}
    let tags
    if (typeof args.title === 'string' && args.title.trim()) metadata.title = args.title.trim()
    for (const key of ['subtitle', 'description', 'publisher', 'publishedYear', 'language', 'isbn', 'asin']) {
      if (typeof args[key] === 'string') metadata[key] = args[key].trim() || null
      else if (key === 'publishedYear' && typeof args[key] === 'number') metadata[key] = String(args[key])
    }
    for (const key of ['explicit', 'abridged']) {
      if (typeof args[key] === 'boolean') metadata[key] = args[key]
    }
    for (const key of ['narrators', 'genres']) {
      if (args[key] !== undefined) metadata[key] = [...new Set(stringArray(args[key], key).map((v) => v.trim()))]
    }
    if (args.tags !== undefined) tags = [...new Set(stringArray(args.tags, 'tags').map((v) => v.trim()))]
    if (args.authors !== undefined) {
      metadata.authors = stringArray(args.authors, 'authors').map((name) => ({ name: name.trim() }))
    }
    if (args.series !== undefined) {
      if (!Array.isArray(args.series) || args.series.some((s) => typeof s?.name !== 'string' || !s.name.trim())) throw new AssistantError('series must be a list of {name, sequence}')
      metadata.series = args.series.map((s) => ({ name: s.name.trim(), sequence: s.sequence != null && String(s.sequence).trim() ? String(s.sequence).trim() : null }))
    }
    if (!Object.keys(metadata).length && !tags) throw new AssistantError('Nothing to change')
    const proposal = {
      type: 'metadata',
      libraryItemId: libraryItem.id,
      itemTitle: libraryItem.media.title,
      metadata
    }
    if (tags) proposal.tags = tags
    return proposal
  }
}

// ---------------------------------------------------------------------------
// Conversation

function systemPrompt(context, extra, vision = false) {
  const lines = [
    'You are the library assistant in Audiobookshelf, an audiobook server. You help an admin organize their books.',
    'You can look things up with the search_library, list_items_in_folder, get_item and list_collections tools, and look books up online with search_online_metadata.',
    'You cannot change anything yourself. To change something, call a propose_* tool. Each proposal is shown to the user with an Apply button, and nothing happens until they press it. After proposing, tell the user briefly what you proposed.',
    'How the library works: each book is one folder on disk. Subfolders named "Disc 1", "CD 2" and so on belong to their parent book. A book can also be a single audio file. Files are identified by their ino.',
    'Merging moves the files of several books into Disc subfolders of one folder. Splitting moves groups of files into a new subfolder per book. Use the file order tool when only the playback order is wrong.',
    'You can propose: splitting, merging and moving books, file order (and leaving audio files out of playback), collections (new, add to, or change one), covers, and book details (title, subtitle, authors, narrators, series, genres, tags, description, publisher, year, language, ISBN, ASIN, explicit, abridged). You can also move a book to another folder (propose_move), for example to tidy the library into Author/Series/Title folders; propose one move per book, and check the current paths with list_items_in_folder first. You cannot delete books, files or collections, edit chapters, or change playlists and listening progress; say so if asked.',
    'When you fill in details from an online search, only propose values that clearly belong to the same book, and keep good existing values.',
    'Use only ids and inos you got from a tool; never invent them. Call get_item before proposing a split or a file order, and use file names, track tags, album tags and durations to work out the right grouping and order.',
    'If a request is ambiguous, ask a short question instead of guessing. Keep answers short. Plain text, no tables.'
  ]
  const where = []
  if (context.libraryId) where.push(`Current library id: ${context.libraryId}${context.libraryName ? ` (${context.libraryName})` : ''}.`)
  if (context.libraryItemId) where.push(`The user is ${context.itemIsPlaying ? 'listening to' : 'looking at'} the book with id ${context.libraryItemId}${context.libraryItemTitle ? ` ("${context.libraryItemTitle}")` : ''}. "This book" means this one.`)
  if (context.selectedItemIds?.length) where.push(`The user has selected these books: ${context.selectedItemIds.join(', ')}. "These books" means these.`)
  if (context.page) {
    const { type, name, books, more } = context.page
    const list = books.map((b) => `${b.id}: "${b.title}"${b.sequence ? ` (#${b.sequence})` : ''}, folder "${b.path}"`).join('; ')
    const intro = `The user has the ${type} page "${name}" open, showing ${books.length + more} book(s)`
    const meaning = context.selectedItemIds?.length ? '' : ' "These books" means these.'
    where.push(books.length ? `${intro}: ${list}${more ? `; and ${more} more` : ''}.${meaning}` : `${intro}.`)
  }
  if (context.bookshelf) where.push(context.bookshelf)
  if (!context.page && context.visibleBooks?.length) {
    const list = context.visibleBooks.map((b) => `${b.id}: "${b.title}"${b.series ? ` (${b.series})` : ''}, folder "${b.path}"${b.shownAs ? `, ${b.shownAs}` : ''}`).join('; ')
    const meaning = context.selectedItemIds?.length ? '' : ' "These books" or "the books here" means these; more may be off screen, so when the user means the whole (filtered) list, use the tools to find the rest, for example search_library by series or author.'
    where.push(`These ${context.visibleBooks.length} book(s) are on the user's screen, top to bottom: ${list}.${meaning}`)
  }
  if (vision) lines.push('You can look at covers and image files with view_image, for example to check that a cover shows the right book before proposing it.')
  if (where.length) lines.push(where.join(' '))
  if (extra) lines.push(extra)
  return lines.join('\n')
}

/**
 * Clean the conversation sent by the client. Only user, assistant and tool messages are kept.
 */
function sanitizeHistory(messages) {
  if (!Array.isArray(messages)) throw new AssistantError('messages must be a list')
  const out = []
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    if (m.role === 'user' && typeof m.content === 'string') {
      out.push({ role: 'user', content: m.content })
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: typeof m.content === 'string' ? m.content : '' }
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) msg.tool_calls = m.tool_calls
      out.push(msg)
    } else if (m.role === 'tool' && typeof m.tool_call_id === 'string') {
      out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) })
    }
  }
  if (!out.length || out[out.length - 1].role !== 'user') throw new AssistantError('The last message must be from the user')
  return out
}

/**
 * Run the conversation until the model answers without calling a tool.
 *
 * @param {import('../models/User')} user
 * @param {Object[]} history messages without the system prompt; the last one is the user's
 * @param {Object} context {libraryId, libraryItemId, itemIsPlaying, selectedItemIds, page: {type, id}, visibleItems: [{id, seriesName?}], bookshelf: {filterBy, orderBy, orderDesc, collapseSeries, total}}
 * @param {(toolName:string) => void} [onProgress] called before each tool runs
 * @returns {Promise<{messages:Object[], reply:string, proposals:Object[]}>}
 */
async function chat(user, history, context = {}, onProgress = () => {}) {
  const settings = Database.serverSettings
  if (!isConfigured(settings)) throw new AssistantError('The assistant is not set up', 404)

  const cleanContext = {
    libraryId: typeof context.libraryId === 'string' ? context.libraryId : null,
    libraryItemId: typeof context.libraryItemId === 'string' ? context.libraryItemId : null,
    itemIsPlaying: context.itemIsPlaying === true,
    selectedItemIds: Array.isArray(context.selectedItemIds) ? context.selectedItemIds.filter((id) => typeof id === 'string').slice(0, 200) : []
  }
  cleanContext.page = await pageBooks(user, context.page).catch((error) => {
    Logger.warn(`[assistant] Could not read the open page`, error)
    return null
  })
  if (!cleanContext.page) {
    cleanContext.bookshelf = await describeBookshelf(context.bookshelf).catch(() => null)
    cleanContext.visibleBooks = await visibleBooks(user, context.visibleItems).catch((error) => {
      Logger.warn(`[assistant] Could not read the books on screen`, error)
      return []
    })
  }
  if (cleanContext.libraryId) {
    const library = await Database.libraryModel.findByPk(cleanContext.libraryId)
    if (library && user.checkCanAccessLibrary(library.id)) cleanContext.libraryName = library.name
    else cleanContext.libraryId = null
  }
  if (cleanContext.libraryItemId) {
    const li = await Database.libraryItemModel.getExpandedById(cleanContext.libraryItemId).catch(() => null)
    if (li && user.checkCanAccessLibraryItem(li)) {
      cleanContext.libraryItemTitle = li.media.title
      if (!cleanContext.libraryId) cleanContext.libraryId = li.libraryId
    } else cleanContext.libraryItemId = null
  }

  const messages = sanitizeHistory(history)
  const startLength = messages.length
  const system = { role: 'system', content: systemPrompt(cleanContext, settings.assistantInstructions, !!settings.assistantVision) }
  const proposals = []

  for (let step = 0; step < MAX_STEPS; step++) {
    const message = await callModel(settings, [system, ...messages], toolDefinitions(settings))
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls.filter((tc) => tc?.function?.name) : []
    const assistantMessage = { role: 'assistant', content: stripThinking(message.content) || '' }
    if (toolCalls.length) {
      assistantMessage.tool_calls = toolCalls.map((tc, i) => ({
        id: tc.id || `call_${Date.now()}_${step}_${i}`,
        type: 'function',
        function: { name: tc.function.name, arguments: typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments || {}) }
      }))
    }
    messages.push(assistantMessage)
    if (!toolCalls.length) {
      return finish(assistantMessage.content)
    }

    // Images can't go in tool results, so they follow as one user message after them
    const images = []
    for (const tc of assistantMessage.tool_calls) {
      const name = tc.function.name
      let result
      try {
        const handler = toolHandlers[name]
        if (!handler) throw new AssistantError(`Unknown tool "${name}"`)
        let args
        try {
          args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}
        } catch {
          throw new AssistantError('The tool arguments are not valid JSON')
        }
        onProgress(name)
        const value = await handler({ user, context: cleanContext }, args || {})
        if (name === 'view_image') {
          if (!settings.assistantVision) throw new AssistantError('Image viewing is turned off in the assistant settings')
          images.push({ type: 'text', text: `Image for tool call ${tc.id}: ${value.label}` }, { type: 'image_url', image_url: { url: value.image } })
          result = { ok: true, note: 'The image follows in the next message.' }
        } else if (name.startsWith('propose_')) {
          const proposal = { id: tc.id, ...value }
          proposals.push(proposal)
          result = { ok: true, proposalId: tc.id, note: 'Shown to the user with an Apply button. Nothing has changed yet.' }
        } else {
          result = value
        }
      } catch (error) {
        if (!(error instanceof AssistantError)) Logger.error(`[Assistant] Tool "${name}" failed`, error)
        result = { error: error.message }
      }
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) })
    }
    if (images.length) messages.push({ role: 'user', content: images })
  }

  const reply = 'I stopped because this took too many steps. Try a smaller request.'
  messages.push({ role: 'assistant', content: reply })
  return finish(reply)

  function finish(reply) {
    const clean = withoutImages(messages)
    return { messages: clean, newMessages: clean.slice(startLength), reply, proposals }
  }
}

module.exports = {
  pageBooks,
  describeBookshelf,
  visibleBooks,
  AssistantError,
  isConfigured,
  listModels,
  chat,
  stripThinking,
  chatCompletionsUrl,
  modelsUrl,
  sanitizeHistory,
  toolHandlers,
  systemPrompt
}
