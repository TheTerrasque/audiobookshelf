/**
 * Fork: merge several book library items into one, or split one into several,
 * by moving the files on disk and rescanning.
 *
 * move:  the item's folder (or single file) to another folder of the same library folder,
 *          for example "Author/Series/Title".
 *
 * Layouts produced:
 *   split: <item folder>/<part title>/<files>           (one subfolder per part)
 *   merge: <target>/Disc 1/<files of item 1>, <target>/Disc 2/..., the first item's
 *          other files (cover, metadata) go in <target> itself. "Disc N" subfolders
 *          are grouped into one book by the scanner and ordered by disc number.
 *
 * The first part of a split, and the first item of a merge, keep their library item
 * record (id, progress, collections, playlists). The other merged items are removed.
 * Every move is recorded in <MetadataPath>/logs/organize/ so it can be undone by hand.
 */
const Path = require('path')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const Watcher = require('../Watcher')
const LibraryItemScanner = require('../scanner/LibraryItemScanner')
const AudioFileScanner = require('../scanner/AudioFileScanner')
const { filePathToPOSIX, sanitizeFilename, isSameOrSubPath } = require('./fileUtils')
const mediaVersions = require('./mediaVersions')
const { Op } = require('sequelize')

const DISC_DIR_RE = /^(cd|dis[ck])\s*\d{1,3}$/i

class OrganizeError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

/** Only one organize operation at a time: they move files and rescan. */
let busy = false

/**
 * @param {string} name
 * @param {string} fallback
 */
function folderNameFromTitle(name, fallback) {
  let folder = sanitizeFilename(String(name || '').trim()) || ''
  folder = folder.trim()
  if (!folder || folder === '.' || folder === '..') folder = fallback
  return folder
}

/**
 * Unique, flat file name for a file moved into destDir.
 *
 * @param {import('../models/LibraryItem').LibraryFileObject} libraryFile
 * @param {Set<string>} usedNames lowercased names already planned for destDir
 */
function planFileName(libraryFile, usedNames) {
  const base = libraryFile.metadata.filename
  const candidates = [base]
  const relDir = Path.posix.dirname(filePathToPOSIX(libraryFile.metadata.relPath || ''))
  if (relDir && relDir !== '.') {
    candidates.push(`${relDir.split('/').join(' - ')} - ${base}`)
  }
  const ext = Path.extname(base)
  const stem = Path.basename(base, ext)
  for (let i = 2; i < 1000; i++) candidates.push(`${stem} (${i})${ext}`)

  for (const candidate of candidates) {
    const name = sanitizeFilename(candidate) || candidate
    if (!usedNames.has(name.toLowerCase())) {
      usedNames.add(name.toLowerCase())
      return name
    }
  }
  throw new OrganizeError(`Could not find a free file name for "${base}"`)
}

/**
 * @param {string} dirPath
 * @returns {Promise<Set<string>>} lowercased names of entries in dirPath (empty if missing)
 */
async function existingNames(dirPath) {
  const names = await fs.readdir(dirPath).catch(() => [])
  return new Set(names.map((n) => n.toLowerCase()))
}

/**
 * Move files in order; on failure move the moved ones back and rethrow.
 *
 * @param {{from:string, to:string}[]} moves
 * @returns {Promise<{from:string, to:string}[]>} moves done
 */
async function executeMoves(moves) {
  const done = []
  try {
    for (const move of moves) {
      if (move.from === move.to) continue
      await fs.ensureDir(Path.dirname(move.to))
      if (await fs.pathExists(move.to)) {
        throw new OrganizeError(`Destination already exists: "${move.to}"`, 409)
      }
      await fs.move(move.from, move.to, { overwrite: false })
      done.push(move)
    }
  } catch (error) {
    Logger.error(`[itemOrganizer] Move failed, moving ${done.length} file(s) back`, error)
    for (const move of done.reverse()) {
      await fs.move(move.to, move.from, { overwrite: false }).catch((err) => {
        Logger.error(`[itemOrganizer] Could not move "${move.to}" back to "${move.from}"`, err)
      })
    }
    if (error instanceof OrganizeError) throw error
    throw new OrganizeError(`Moving files failed: ${error.message}. No changes were kept.`, 500)
  }
  return done
}

/**
 * Remove directories under root (and root itself if removeRoot) that are now empty.
 * Hidden/OS junk files (.DS_Store, Thumbs.db, @eaDir) do not count as content.
 *
 * @param {string} root
 * @param {boolean} removeRoot
 */
async function removeEmptyDirs(root, removeRoot) {
  const junk = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '@eadir'])
  const walk = async (dir, isRoot) => {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return false
    }
    let hasContent = false
    for (const entry of entries) {
      const full = Path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (junk.has(entry.name.toLowerCase())) continue
        if (!(await walk(full, false))) hasContent = true
      } else if (!junk.has(entry.name.toLowerCase())) {
        hasContent = true
      }
    }
    if (!hasContent && (!isRoot || removeRoot)) {
      await fs.remove(dir).catch((err) => Logger.warn(`[itemOrganizer] Could not remove empty folder "${dir}"`, err))
      return true
    }
    return !hasContent
  }
  if (await fs.pathExists(root)) await walk(root, true)
}

async function writeLog(kind, data) {
  if (!global.MetadataPath) return null
  try {
    const dir = Path.join(global.MetadataPath, 'logs', 'organize')
    await fs.ensureDir(dir)
    const file = Path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${kind}.json`)
    await fs.writeFile(file, JSON.stringify({ kind, date: new Date().toISOString(), ...data }, null, 2))
    return file
  } catch (error) {
    Logger.error(`[itemOrganizer] Failed to write organize log`, error)
    return null
  }
}

async function getLibraryWithFolder(libraryId, libraryFolderId) {
  const library = await Database.libraryModel.findByPk(libraryId, {
    include: {
      model: Database.libraryFolderModel,
      where: { id: libraryFolderId }
    }
  })
  if (!library?.libraryFolders?.length) throw new OrganizeError('Library folder not found', 404)
  return { library, folder: library.libraryFolders[0] }
}

/**
 * File versions (M4B encodes etc.) describe the old content; drop the records and selections.
 * Folders in the version store are kept, like on item removal.
 */
async function dropVersions(libraryItemId) {
  const versions = await Database.mediaVersionModel.getForLibraryItem(libraryItemId)
  for (const version of versions) {
    await mediaVersions.clearSelectionsForVersion(libraryItemId, version.id)
    await version.destroy()
  }
  if (versions.length) Logger.info(`[itemOrganizer] Removed ${versions.length} file version record(s) of "${libraryItemId}"`)
}

/**
 * Put the book's audio and ebook files in the given order (files not listed keep their order at the end),
 * then recompute duration and chapters. Ebook files go first in libraryFiles, as PATCH /api/items/:id/ebook does.
 *
 * @param {import('../models/LibraryItem')} libraryItem expanded
 * @param {string[]} orderedInos
 * @param {string} [title]
 */
async function finalizeBook(libraryItem, orderedInos, title) {
  const media = libraryItem.media
  const position = new Map(orderedInos.map((ino, i) => [ino, i]))
  const audioFiles = [...(media.audioFiles || [])]
  audioFiles.sort((a, b) => {
    const pa = position.has(a.ino) ? position.get(a.ino) : Number.MAX_SAFE_INTEGER
    const pb = position.has(b.ino) ? position.get(b.ino) : Number.MAX_SAFE_INTEGER
    if (pa !== pb) return pa - pb
    return (a.index || 0) - (b.index || 0)
  })
  let index = 1
  for (const af of audioFiles) {
    af.manuallyVerified = true
    af.index = af.exclude ? -1 : index++
  }
  media.audioFiles = audioFiles
  media.changed('audioFiles', true)

  if (title) media.title = title

  const ebookFiles = libraryItem.libraryFiles.filter((lf) => lf.fileType === 'ebook')
  if (ebookFiles.length > 1) {
    const ebookPos = (lf) => (position.has(lf.ino) ? position.get(lf.ino) : Number.MAX_SAFE_INTEGER)
    const sortedEbooks = ebookFiles
      .map((lf, i) => ({ lf, i }))
      .sort((a, b) => ebookPos(a.lf) - ebookPos(b.lf) || a.i - b.i)
      .map(({ lf }) => lf)
    libraryItem.libraryFiles = [...sortedEbooks, ...libraryItem.libraryFiles.filter((lf) => lf.fileType !== 'ebook')]
    libraryItem.changed('libraryFiles', true)
    await libraryItem.save()
  }

  const included = audioFiles.filter((af) => !af.exclude)
  media.duration = included.reduce((sum, af) => sum + (isNaN(af.duration) ? 0 : af.duration), 0)
  if (included.length) {
    media.chapters = AudioFileScanner.getBookChaptersFromAudioFiles(media.title, included, { addLog: () => {} })
    media.changed('chapters', true)
  }
  await media.save()
}

/**
 * @this {import('../routers/ApiRouter')}
 * @param {import('../models/LibraryItem')} libraryItem expanded
 * @param {{title:string, sequence?:string, fileInos:string[]}[]} parts
 * @returns {Promise<{libraryItemIds:string[], logFile:string|null}>}
 */
async function splitLibraryItem(libraryItem, parts) {
  if (!libraryItem.isBook) throw new OrganizeError('Only books can be split')
  if (libraryItem.isFile) throw new OrganizeError('A single file in the library root cannot be split')
  if (libraryItem.isMissing) throw new OrganizeError('Item is missing')
  if (!Array.isArray(parts) || parts.length < 2 || parts.length > 200) throw new OrganizeError('Give at least 2 parts')

  const filesByIno = new Map(libraryItem.libraryFiles.map((lf) => [lf.ino, lf]))
  const assigned = new Set()
  for (const part of parts) {
    if (!part || typeof part.title !== 'string' || !part.title.trim()) throw new OrganizeError('Every part needs a title')
    if (!Array.isArray(part.fileInos) || !part.fileInos.length) throw new OrganizeError(`Part "${part.title}" has no files`)
    for (const ino of part.fileInos) {
      if (!filesByIno.has(ino)) throw new OrganizeError(`File "${ino}" is not in this item`)
      if (assigned.has(ino)) throw new OrganizeError(`File "${filesByIno.get(ino).metadata.filename}" is in more than one part`)
      assigned.add(ino)
    }
    if (!part.fileInos.some((ino) => ['audio', 'ebook'].includes(filesByIno.get(ino).fileType))) {
      throw new OrganizeError(`Part "${part.title}" has no audio or ebook files`)
    }
  }
  const unassignedMedia = libraryItem.libraryFiles.filter((lf) => ['audio', 'ebook'].includes(lf.fileType) && !assigned.has(lf.ino))
  if (unassignedMedia.length) {
    throw new OrganizeError(`Every audio and ebook file must be in a part (missing: ${unassignedMedia.map((lf) => lf.metadata.filename).join(', ')})`)
  }

  const itemPath = filePathToPOSIX(libraryItem.path)
  const baseName = Path.posix.basename(itemPath)
  const usedFolders = new Set()
  const plannedParts = []
  for (let i = 0; i < parts.length; i++) {
    let folderName = folderNameFromTitle(parts[i].title, `Part ${i + 1}`)
    if (DISC_DIR_RE.test(folderName)) folderName = `${baseName} - ${folderName}`
    let unique = folderName
    for (let n = 2; usedFolders.has(unique.toLowerCase()); n++) unique = `${folderName} (${n})`
    usedFolders.add(unique.toLowerCase())

    const dir = Path.posix.join(itemPath, unique)
    const usedNames = await existingNames(dir)
    const moves = []
    for (const ino of parts[i].fileInos) {
      const lf = filesByIno.get(ino)
      const from = filePathToPOSIX(lf.metadata.path)
      if (Path.posix.dirname(from) === dir) {
        usedNames.add(lf.metadata.filename.toLowerCase())
        continue // already in place
      }
      moves.push({ from, to: Path.posix.join(dir, planFileName(lf, usedNames)) })
    }
    plannedParts.push({
      title: parts[i].title.trim(),
      sequence: (typeof parts[i].sequence === 'string' && parts[i].sequence.trim()) || null,
      fileInos: parts[i].fileInos,
      dir,
      relPath: Path.posix.join(libraryItem.relPath, unique),
      moves
    })
  }

  const { library, folder } = await getLibraryWithFolder(libraryItem.libraryId, libraryItem.libraryFolderId)

  if (busy) throw new OrganizeError('Another merge or split is in progress', 409)
  busy = true
  Watcher.addIgnoreDir(itemPath)
  try {
    const allMoves = plannedParts.flatMap((p) => p.moves)
    await executeMoves(allMoves)
    await removeEmptyDirsUnder(itemPath, plannedParts.map((p) => p.dir))
    const logFile = await writeLog('split', { libraryItemId: libraryItem.id, title: libraryItem.media.title, moves: allMoves })
    Logger.info(`[itemOrganizer] Split "${libraryItem.media.title}" into ${plannedParts.length} folders (${allMoves.length} files moved)`)

    await dropVersions(libraryItem.id)

    // First part keeps the existing record
    const first = plannedParts[0]
    await LibraryItemScanner.scanLibraryItem(libraryItem.id, { path: first.dir, relPath: first.relPath, libraryFolderId: folder.id, isFile: false })
    const resultIds = [libraryItem.id]

    const original = libraryItem.media
    const originalAuthors = (original.authors || []).map((a) => a.name)
    const originalSeries = (original.series || []).map((s) => ({ name: s.name, sequence: s.bookSeries?.sequence || null }))

    for (let i = 1; i < plannedParts.length; i++) {
      const newItem = await LibraryItemScanner.scanPotentialNewLibraryItem(plannedParts[i].dir, library, folder, false)
      if (!newItem) {
        Logger.error(`[itemOrganizer] No library item created for "${plannedParts[i].dir}"`)
        continue
      }
      SocketAuthority.libraryItemEmitter('item_added', newItem)
      resultIds.push(newItem.id)
    }

    // Series for every part: the original's, or else the one the scanner read from the
    // folder the parts now sit in (usually the series name, e.g. "Series/Book 2")
    let seriesNames = originalSeries.map((s) => s.name)
    if (!seriesNames.length) {
      for (const id of resultIds.slice(1)) {
        const scanned = await Database.libraryItemModel.getExpandedById(id)
        const names = (scanned?.media.series || []).map((s) => s.name)
        if (names.length) {
          seriesNames = names
          break
        }
      }
    }
    const originalCoverPath = original.coverPath && (await fs.pathExists(original.coverPath)) ? original.coverPath : null

    // Titles, order, authors, series and cover
    for (let i = 0; i < resultIds.length; i++) {
      const part = plannedParts[i]
      const item = await Database.libraryItemModel.getExpandedById(resultIds[i])
      if (!item) continue
      await finalizeBook(item, part.fileInos, part.title)
      if (i > 0 && !item.media.authors?.length && originalAuthors.length) {
        const authorData = await item.media.updateAuthorsFromRequest(originalAuthors, item.libraryId)
        authorData?.authorsAdded?.forEach((au) => Database.addAuthorToFilterData(item.libraryId, au.name, au.id))
      }
      if (seriesNames.length) {
        const series = seriesNames.map((name) => {
          const orig = originalSeries.find((s) => s.name === name)
          return { name, sequence: part.sequence || (i === 0 ? orig?.sequence || null : null) }
        })
        const seriesData = await item.media.updateSeriesFromRequest(series, item.libraryId)
        seriesData?.seriesAdded?.forEach((se) => Database.addSeriesToFilterData(item.libraryId, se.name, se.id))
        if (seriesData?.seriesRemoved?.length) await this.checkRemoveEmptySeries(seriesData.seriesRemoved.map((se) => se.id))
      }
      if (!item.media.coverPath && originalCoverPath) {
        item.media.coverPath = originalCoverPath
        await item.media.save()
      }
      const updated = await Database.libraryItemModel.getExpandedById(resultIds[i])
      updated.changed('updatedAt', true)
      await updated.save()
      await updated.saveMetadataFile()
      SocketAuthority.libraryItemEmitter('item_updated', updated)
    }

    await Database.resetLibraryIssuesFilterData(libraryItem.libraryId)
    return { libraryItemIds: resultIds, logFile }
  } finally {
    Watcher.removeIgnoreDir(itemPath)
    busy = false
  }
}

/**
 * Remove empty folders inside root, except the ones in keep (and root itself).
 */
async function removeEmptyDirsUnder(root, keep) {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const full = Path.posix.join(root, entry.name)
    if (keep.some((k) => isSameOrSubPath(full, k) || isSameOrSubPath(k, full))) continue
    await removeEmptyDirs(full, true)
  }
}

/**
 * Deepest folder containing all paths.
 * @param {string[]} paths posix
 */
function commonDir(paths) {
  const split = paths.map((p) => p.split('/'))
  const out = []
  for (let i = 0; i < split[0].length; i++) {
    const seg = split[0][i]
    if (split.every((parts) => parts[i] === seg)) out.push(seg)
    else break
  }
  return out.join('/') || '/'
}

/**
 * @this {import('../routers/ApiRouter')}
 * @param {import('../models/LibraryItem')[]} libraryItems expanded, in the order to merge
 * @param {{title?:string}} options
 * @returns {Promise<{libraryItemId:string, removedLibraryItemIds:string[], logFile:string|null}>}
 */
async function mergeLibraryItems(libraryItems, options = {}) {
  if (!Array.isArray(libraryItems) || libraryItems.length < 2) throw new OrganizeError('Select at least 2 books to merge')
  const primary = libraryItems[0]
  for (const item of libraryItems) {
    if (!item.isBook) throw new OrganizeError('Only books can be merged')
    if (item.isMissing) throw new OrganizeError(`"${item.media.title}" is missing`)
    if (item.libraryId !== primary.libraryId || item.libraryFolderId !== primary.libraryFolderId) {
      throw new OrganizeError('Books must be in the same library folder')
    }
  }

  const { library, folder } = await getLibraryWithFolder(primary.libraryId, primary.libraryFolderId)
  const folderPath = filePathToPOSIX(folder.path).replace(/\/+$/, '')
  const itemPaths = libraryItems.map((li) => filePathToPOSIX(li.path))
  const itemDirs = libraryItems.map((li, i) => (li.isFile ? Path.posix.dirname(itemPaths[i]) : itemPaths[i]))

  const title = (typeof options.title === 'string' && options.title.trim()) || primary.media.title
  const parent = commonDir(itemDirs.map((d, i) => (libraryItems[i].isFile ? d : Path.posix.dirname(d))))

  // Merge in place when the common parent holds exactly these books and nothing else of the library:
  // e.g. "Book/Ch 1-4", "Book/Ch 5" -> "Book/Disc 1", "Book/Disc 2"
  let target = null
  if (parent !== folderPath && isSameOrSubPath(folderPath, parent) && libraryItems.every((li) => !li.isFile)) {
    const others = await Database.libraryItemModel.count({
      where: {
        libraryId: primary.libraryId,
        id: { [Op.notIn]: libraryItems.map((li) => li.id) },
        path: { [Op.startsWith]: parent + '/' }
      }
    })
    const direct = await fs.readdir(parent, { withFileTypes: true }).catch(() => [])
    const directMedia = direct.some((e) => e.isFile() && /\.(mp3|m4a|m4b|aac|flac|ogg|opus|oga|wma|wav|webm|webma|mka|awb|caf|mp4|aiff|aif|epub|pdf|mobi|azw3|cbr|cbz)$/i.test(e.name))
    if (!others && !directMedia) target = parent
  }
  if (!target) {
    target = Path.posix.join(parent, folderNameFromTitle(title, 'Merged book'))
    if (itemDirs.some((d, i) => !libraryItems[i].isFile && d === target)) {
      // A selected book already lives at <parent>/<title>: merge into that folder
    } else if (await fs.pathExists(target)) {
      throw new OrganizeError(`Folder "${target}" already exists`, 409)
    }
  }
  if (!isSameOrSubPath(folderPath, target) || target === folderPath) throw new OrganizeError('Invalid target folder')
  for (let i = 0; i < libraryItems.length; i++) {
    if (!libraryItems[i].isFile && isSameOrSubPath(itemDirs[i], target) && itemDirs[i] !== target) {
      throw new OrganizeError('A selected book contains the target folder')
    }
  }

  // Stage everything in a hidden folder first so source folders named "Disc N" cannot collide
  const staging = Path.posix.join(target, `.abs-merge-${Date.now()}`)
  const stageMoves = []
  const finalDirs = []
  const orderedInos = []
  for (let i = 0; i < libraryItems.length; i++) {
    const li = libraryItems[i]
    const discName = `Disc ${i + 1}`
    const stageDisc = Path.posix.join(staging, discName)
    const stageRoot = Path.posix.join(staging, 'root')
    const usedDisc = new Set()
    const usedRoot = new Set()
    for (const af of li.media.audioFiles || []) orderedInos.push(af.ino)
    for (const lf of li.libraryFiles) if (lf.fileType === 'ebook') orderedInos.push(lf.ino)
    for (const lf of li.libraryFiles) {
      const isMedia = ['audio', 'ebook'].includes(lf.fileType)
      const toRoot = i === 0 && !isMedia
      const to = toRoot ? Path.posix.join(stageRoot, planFileName(lf, usedRoot)) : Path.posix.join(stageDisc, planFileName(lf, usedDisc))
      stageMoves.push({ from: filePathToPOSIX(lf.metadata.path), to })
    }
    finalDirs.push({ from: stageDisc, to: Path.posix.join(target, discName) })
  }

  if (busy) throw new OrganizeError('Another merge or split is in progress', 409)
  busy = true
  const ignored = [...new Set([target, ...itemDirs])]
  ignored.forEach((d) => Watcher.addIgnoreDir(d))
  let logFile = null
  try {
    await executeMoves(stageMoves)

    // Source folders are now empty (apart from files the scanner ignores)
    for (let i = 0; i < libraryItems.length; i++) {
      if (!libraryItems[i].isFile && itemDirs[i] !== target) await removeEmptyDirs(itemDirs[i], true)
    }
    if (await fs.pathExists(target)) await removeEmptyDirsUnder(target, [staging])

    // Staging -> final layout
    const finalMoves = []
    for (const d of finalDirs) {
      if (await fs.pathExists(d.from)) finalMoves.push(d)
    }
    const stageRoot = Path.posix.join(staging, 'root')
    const rootFiles = await fs.readdir(stageRoot).catch(() => [])
    for (const name of rootFiles) finalMoves.push({ from: Path.posix.join(stageRoot, name), to: Path.posix.join(target, name) })
    try {
      await executeMoves(finalMoves)
    } catch (error) {
      Logger.error(`[itemOrganizer] Merge: files are staged in "${staging}"`, error)
      throw new OrganizeError(`Could not finish the merge (${error.message}). Files are in "${staging}"; see the organize log.`, 500)
    } finally {
      await removeEmptyDirs(staging, true)
    }

    const moves = stageMoves.map((m) => {
      let to = m.to
      for (const d of finalMoves) {
        if (to === d.from || to.startsWith(d.from + '/')) to = d.to + to.slice(d.from.length)
      }
      return { from: m.from, to }
    })
    logFile = await writeLog('merge', { libraryItemIds: libraryItems.map((li) => li.id), titles: libraryItems.map((li) => li.media.title), target, moves })
    Logger.info(`[itemOrganizer] Merged ${libraryItems.length} books into "${target}" (${moves.length} files moved)`)

    // Remove the other records first so their files are not claimed by two items
    const removedIds = []
    for (const li of libraryItems.slice(1)) {
      const seriesIds = (li.media.series || []).map((s) => s.id)
      const authorIds = (li.media.authors || []).map((a) => a.id)
      await this.handleDeleteLibraryItem(li.id, [li.media.id], li.libraryId)
      if (seriesIds.length) await this.checkRemoveEmptySeries(seriesIds)
      if (authorIds.length) await this.checkRemoveAuthorsWithNoBooks(authorIds)
      removedIds.push(li.id)
    }

    await dropVersions(primary.id)
    const relPath = target.slice(folderPath.length + 1)
    await LibraryItemScanner.scanLibraryItem(primary.id, { path: target, relPath, libraryFolderId: folder.id, isFile: false })

    const merged = await Database.libraryItemModel.getExpandedById(primary.id)
    if (merged) {
      await finalizeBook(merged, orderedInos, title)
      // Merged in place: the scanner read the shared folder ("Book/Ch 1-4") as a series name;
      // that folder is now the book itself
      if (target === parent) {
        const folderName = Path.posix.basename(target).toLowerCase()
        const series = merged.media.series || []
        if (series.some((se) => se.name.toLowerCase() === folderName)) {
          const keep = series.filter((se) => se.name.toLowerCase() !== folderName).map((se) => ({ name: se.name, sequence: se.bookSeries?.sequence || null }))
          const seriesData = await merged.media.updateSeriesFromRequest(keep, merged.libraryId)
          if (seriesData?.seriesRemoved?.length) await this.checkRemoveEmptySeries(seriesData.seriesRemoved.map((se) => se.id))
        }
      }
      const updated = await Database.libraryItemModel.getExpandedById(primary.id)
      updated.changed('updatedAt', true)
      await updated.save()
      await updated.saveMetadataFile()
      SocketAuthority.libraryItemEmitter('item_updated', updated)
    }

    await Database.resetLibraryIssuesFilterData(primary.libraryId)
    return { libraryItemId: primary.id, removedLibraryItemIds: removedIds, logFile }
  } finally {
    ignored.forEach((d) => Watcher.removeIgnoreDir(d))
    busy = false
  }
}

/**
 * Clean a folder path relative to the library folder: forward slashes, each part a valid
 * folder name, no "." or "..", no empty parts.
 *
 * @param {string} relPath
 * @returns {string}
 */
function cleanRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) throw new OrganizeError('Give the new folder path')
  const parts = relPath
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
  if (!parts.length) throw new OrganizeError('Give the new folder path')
  if (parts.length > 10) throw new OrganizeError('The folder path is too deep')
  return parts
    .map((part) => {
      if (part === '.' || part === '..') throw new OrganizeError('The folder path cannot contain "." or ".."')
      const clean = sanitizeFilename(part)
      if (!clean || !clean.trim() || clean === '.' || clean === '..') throw new OrganizeError(`"${part}" is not a valid folder name`)
      return clean.trim()
    })
    .join('/')
}

/**
 * Work out and check a move without changing anything.
 *
 * @param {import('../models/LibraryItem')} libraryItem expanded
 * @param {string} newRelPath folder path relative to the library folder, e.g. "Author/Series/Title"
 * @returns {Promise<{from:string, target:string, relPath:string, oldRelPath:string, folderPath:string, folderId:string, unchanged:boolean}>}
 */
async function planMove(libraryItem, newRelPath) {
  if (!libraryItem.isBook) throw new OrganizeError('Only books can be moved')
  if (libraryItem.isMissing) throw new OrganizeError(`"${libraryItem.media.title}" is missing`)
  const relPath = cleanRelPath(newRelPath)
  const { folder } = await getLibraryWithFolder(libraryItem.libraryId, libraryItem.libraryFolderId)
  const folderPath = filePathToPOSIX(folder.path).replace(/\/+$/, '')
  const from = filePathToPOSIX(libraryItem.path)
  const itemDir = libraryItem.isFile ? Path.posix.dirname(from) : from
  const target = Path.posix.join(folderPath, relPath)
  const oldRelPath = filePathToPOSIX(libraryItem.relPath)
  const result = { from, target, relPath, oldRelPath, folderPath, folderId: folder.id, unchanged: false }

  if (!libraryItem.isFile && target === from) return { ...result, unchanged: true }
  if (!isSameOrSubPath(folderPath, target) || target === folderPath) throw new OrganizeError('Invalid target folder')
  if (!libraryItem.isFile && isSameOrSubPath(from, target)) throw new OrganizeError('A book cannot be moved into its own folder')
  if (await fs.pathExists(target)) throw new OrganizeError(`Folder "${relPath}" already exists`, 409)

  // The new folder must not sit inside another book's folder (the scanner would see one book)
  let dir = Path.posix.dirname(target)
  while (dir.length > folderPath.length) {
    if (dir !== itemDir) {
      const owner = await Database.libraryItemModel.findOne({ where: { libraryId: libraryItem.libraryId, path: dir, isFile: false } })
      if (owner && owner.id !== libraryItem.id) throw new OrganizeError(`"${Path.posix.relative(folderPath, dir)}" is the folder of another book`, 409)
    }
    dir = Path.posix.dirname(dir)
  }
  // A folder book's subfolders belong to it; another book's files directly in a parent folder are fine
  return result
}

/**
 * After a rescan of moved files: put back the audio order, exclusions, chapters and ebook order
 * that were set before, when the files are still the same (matched by ino, which a move keeps).
 *
 * @param {import('../models/LibraryItem')} libraryItem expanded, after the rescan
 * @param {{audio: Map<string, {index:number, exclude:boolean, manuallyVerified:boolean}>, ebookInos: string[], chapters: Object[]}} before
 */
async function restoreFileState(libraryItem, before) {
  const media = libraryItem.media
  const audioFiles = [...(media.audioFiles || [])]
  const sameAudio = audioFiles.length === before.audio.size && audioFiles.every((af) => before.audio.has(af.ino))
  if (sameAudio && audioFiles.length) {
    for (const af of audioFiles) Object.assign(af, before.audio.get(af.ino))
    audioFiles.sort((a, b) => (a.exclude ? 1e9 : a.index) - (b.exclude ? 1e9 : b.index))
    media.audioFiles = audioFiles
    media.changed('audioFiles', true)
    media.duration = audioFiles.filter((af) => !af.exclude).reduce((sum, af) => sum + (isNaN(af.duration) ? 0 : af.duration), 0)
    if (before.chapters.length) {
      media.chapters = before.chapters
      media.changed('chapters', true)
    }
    await media.save()
  } else if (audioFiles.length) {
    Logger.warn(`[itemOrganizer] Files of "${media.title}" changed during the move; keeping the scanner's track order`)
  }

  const ebooks = libraryItem.libraryFiles.filter((lf) => lf.fileType === 'ebook')
  if (ebooks.length > 1 && ebooks.every((lf) => before.ebookInos.includes(lf.ino))) {
    ebooks.sort((a, b) => before.ebookInos.indexOf(a.ino) - before.ebookInos.indexOf(b.ino))
    libraryItem.libraryFiles = [...ebooks, ...libraryItem.libraryFiles.filter((lf) => lf.fileType !== 'ebook')]
    libraryItem.changed('libraryFiles', true)
    await libraryItem.save()
  }
}

/**
 * Move a book's folder (or single-file book) to a new folder in the same library folder and rescan it.
 * The library item keeps its id, progress, collections, playlists and versions.
 *
 * @this {import('../routers/ApiRouter')}
 * @param {import('../models/LibraryItem')} libraryItem expanded
 * @param {string} newRelPath
 * @returns {Promise<{libraryItemId:string, relPath:string, logFile:string|null}>}
 */
async function moveLibraryItem(libraryItem, newRelPath) {
  const plan = await planMove(libraryItem, newRelPath)
  if (plan.unchanged) return { libraryItemId: libraryItem.id, relPath: plan.relPath, logFile: null }

  // A single-file book becomes a folder book holding that file
  const moves = libraryItem.isFile ? [{ from: plan.from, to: Path.posix.join(plan.target, Path.posix.basename(plan.from)) }] : [{ from: plan.from, to: plan.target }]
  const oldDir = libraryItem.isFile ? Path.posix.dirname(plan.from) : plan.from

  // The rescan sees the moved files as new; keep what was set by hand (order, exclusions, chapters)
  const before = {
    audio: new Map((libraryItem.media.audioFiles || []).map((af) => [af.ino, { index: af.index, exclude: !!af.exclude, manuallyVerified: !!af.manuallyVerified }])),
    ebookInos: libraryItem.libraryFiles.filter((lf) => lf.fileType === 'ebook').map((lf) => lf.ino),
    chapters: JSON.parse(JSON.stringify(libraryItem.media.chapters || []))
  }

  if (busy) throw new OrganizeError('Another merge, split or move is in progress', 409)
  busy = true
  const ignored = [oldDir, plan.target]
  ignored.forEach((d) => Watcher.addIgnoreDir(d))
  try {
    await executeMoves(moves)

    // Remove folders left empty by the move, up to (not including) the library folder
    let parent = libraryItem.isFile ? oldDir : Path.posix.dirname(plan.from)
    while (parent.length > plan.folderPath.length && isSameOrSubPath(plan.folderPath, parent)) {
      await removeEmptyDirs(parent, true)
      if (await fs.pathExists(parent)) break
      parent = Path.posix.dirname(parent)
    }

    const logFile = await writeLog('move', { libraryItemId: libraryItem.id, title: libraryItem.media.title, from: plan.oldRelPath, to: plan.relPath, moves })
    Logger.info(`[itemOrganizer] Moved "${libraryItem.media.title}" from "${plan.oldRelPath}" to "${plan.relPath}"`)

    // A cover stored in the book folder moved with it
    const coverPath = libraryItem.media.coverPath ? filePathToPOSIX(libraryItem.media.coverPath) : null
    if (coverPath) {
      // (a single-file book's cover beside it in a shared folder stays where it is)
      const newCover = !libraryItem.isFile && isSameOrSubPath(plan.from, coverPath) ? plan.target + coverPath.slice(plan.from.length) : null
      if (newCover) {
        libraryItem.media.coverPath = newCover
        await libraryItem.media.save()
      }
    }

    await LibraryItemScanner.scanLibraryItem(libraryItem.id, { path: plan.target, relPath: plan.relPath, libraryFolderId: plan.folderId, isFile: false })
    const updated = await Database.libraryItemModel.getExpandedById(libraryItem.id)
    if (updated) {
      await restoreFileState(updated, before)
      updated.changed('updatedAt', true)
      await updated.save()
      SocketAuthority.libraryItemEmitter('item_updated', updated)
    }
    await Database.resetLibraryIssuesFilterData(libraryItem.libraryId)
    return { libraryItemId: libraryItem.id, relPath: plan.relPath, logFile }
  } finally {
    ignored.forEach((d) => Watcher.removeIgnoreDir(d))
    busy = false
  }
}

module.exports = {
  OrganizeError,
  splitLibraryItem,
  mergeLibraryItems,
  moveLibraryItem,
  planMove,
  cleanRelPath,
  // exported for tests
  commonDir,
  planFileName,
  folderNameFromTitle,
  finalizeBook,
  restoreFileState
}
