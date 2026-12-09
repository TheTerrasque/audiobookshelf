/* global fetch, AbortSignal */
const Logger = require('../Logger')
const Database = require('../Database')
const libraryItemsBookFilters = require('./queries/libraryItemsBookFilters')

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
  const details = {
    ...summary,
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
    otherFiles: otherFiles.slice(0, 50).map((f) => f.metadata?.relPath)
  }
  if (audioFiles.length > MAX_FILES_LISTED) details.note = `Only the first ${MAX_FILES_LISTED} of ${audioFiles.length} audio files are listed`
  return details
}

async function loadItem(user, libraryItemId) {
  if (typeof libraryItemId !== 'string' || !libraryItemId) throw new AssistantError('libraryItemId is required')
  const libraryItem = await Database.libraryItemModel.getExpandedById(libraryItemId)
  if (!libraryItem || !user.checkCanAccessLibraryItem(libraryItem)) throw new AssistantError(`No library item with id "${libraryItemId}"`)
  return libraryItem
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
    description: 'Propose a new order for the files of one book: either its audio files (playback order) or its ebook files (reading order, for books with several ebook files such as comic volumes). Give only audio inos or only ebook inos, and list every one of that kind (for audio, every file that is not excluded), in the new order. Files are not moved. The user must approve it.',
    parameters: {
      type: 'object',
      properties: {
        libraryItemId: { type: 'string' },
        orderedInos: { type: 'array', items: { type: 'string' } }
      },
      required: ['libraryItemId', 'orderedInos']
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
    name: 'propose_metadata',
    description: 'Propose changing the title, subtitle, authors or series of one book. Only the fields given are changed; series and authors replace the current lists. The user must approve it.',
    parameters: {
      type: 'object',
      properties: {
        libraryItemId: { type: 'string' },
        title: { type: 'string' },
        subtitle: { type: 'string' },
        authors: { type: 'array', items: { type: 'string' } },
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

const toolDefinitions = TOOLS.map((t) => ({ type: 'function', function: t }))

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
    const unknown = orderedInos.filter((ino) => !included.some((af) => af.ino === ino))
    if (unknown.length) throw new AssistantError(`These inos are not included audio files of this book: ${unknown.join(', ')}. To order ebook files, give only ebook inos.`)
    const missing = included.filter((af) => !orderedInos.includes(af.ino))
    if (missing.length) throw new AssistantError(`Every included audio file must be listed. Missing: ${missing.map((af) => af.ino).join(', ')}`)
    const excluded = audioFiles.filter((af) => af.exclude)
    const fileName = (ino) => audioFiles.find((af) => af.ino === ino)?.metadata?.relPath || ino
    return {
      type: 'fileOrder',
      fileKind: 'audio',
      libraryItemId: libraryItem.id,
      itemTitle: libraryItem.media.title,
      orderedFileData: [...orderedInos.map((ino) => ({ ino, exclude: false })), ...excluded.map((af) => ({ ino: af.ino, exclude: true }))],
      files: orderedInos.map(fileName)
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

  async propose_metadata({ user }, args) {
    const libraryItem = await loadItem(user, args.libraryItemId)
    if (!libraryItem.isBook) throw new AssistantError('Only books are supported')
    const metadata = {}
    if (typeof args.title === 'string' && args.title.trim()) metadata.title = args.title.trim()
    if (typeof args.subtitle === 'string') metadata.subtitle = args.subtitle.trim() || null
    if (args.authors !== undefined) {
      metadata.authors = stringArray(args.authors, 'authors').map((name) => ({ name: name.trim() }))
    }
    if (args.series !== undefined) {
      if (!Array.isArray(args.series) || args.series.some((s) => typeof s?.name !== 'string' || !s.name.trim())) throw new AssistantError('series must be a list of {name, sequence}')
      metadata.series = args.series.map((s) => ({ name: s.name.trim(), sequence: s.sequence != null && String(s.sequence).trim() ? String(s.sequence).trim() : null }))
    }
    if (!Object.keys(metadata).length) throw new AssistantError('Nothing to change')
    return {
      type: 'metadata',
      libraryItemId: libraryItem.id,
      itemTitle: libraryItem.media.title,
      metadata
    }
  }
}

// ---------------------------------------------------------------------------
// Conversation

function systemPrompt(context, extra) {
  const lines = [
    'You are the library assistant in Audiobookshelf, an audiobook server. You help an admin organize their books.',
    'You can look things up with the search_library, list_items_in_folder, get_item and list_collections tools.',
    'You cannot change anything yourself. To change something, call a propose_* tool. Each proposal is shown to the user with an Apply button, and nothing happens until they press it. After proposing, tell the user briefly what you proposed.',
    'How the library works: each book is one folder on disk. Subfolders named "Disc 1", "CD 2" and so on belong to their parent book. A book can also be a single audio file. Files are identified by their ino.',
    'Merging moves the files of several books into Disc subfolders of one folder. Splitting moves groups of files into a new subfolder per book. Use the file order tool when only the playback order is wrong.',
    'Use only ids and inos you got from a tool; never invent them. Call get_item before proposing a split or a file order, and use file names, track tags, album tags and durations to work out the right grouping and order.',
    'If a request is ambiguous, ask a short question instead of guessing. Keep answers short. Plain text, no tables.'
  ]
  const where = []
  if (context.libraryId) where.push(`Current library id: ${context.libraryId}${context.libraryName ? ` (${context.libraryName})` : ''}.`)
  if (context.libraryItemId) where.push(`The user is ${context.itemIsPlaying ? 'listening to' : 'looking at'} the book with id ${context.libraryItemId}${context.libraryItemTitle ? ` ("${context.libraryItemTitle}")` : ''}. "This book" means this one.`)
  if (context.selectedItemIds?.length) where.push(`The user has selected these books: ${context.selectedItemIds.join(', ')}. "These books" means these.`)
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
 * @param {Object} context {libraryId, libraryItemId, itemIsPlaying, selectedItemIds}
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
  const system = { role: 'system', content: systemPrompt(cleanContext, settings.assistantInstructions) }
  const proposals = []

  for (let step = 0; step < MAX_STEPS; step++) {
    const message = await callModel(settings, [system, ...messages], toolDefinitions)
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
      return { messages, newMessages: messages.slice(startLength), reply: assistantMessage.content, proposals }
    }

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
        if (name.startsWith('propose_')) {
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
  }

  const reply = 'I stopped because this took too many steps. Try a smaller request.'
  messages.push({ role: 'assistant', content: reply })
  return { messages, newMessages: messages.slice(startLength), reply, proposals }
}

module.exports = {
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
