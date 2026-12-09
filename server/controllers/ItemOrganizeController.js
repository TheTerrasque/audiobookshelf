const { Response } = require('express')
const Logger = require('../Logger')
const Database = require('../Database')
const itemOrganizer = require('../utils/itemOrganizer')

/**
 * Fork: merge, split and move book library items by moving their files.
 */
class ItemOrganizeController {
  constructor() {}

  static sendError(res, error) {
    if (error instanceof itemOrganizer.OrganizeError) {
      return res.status(error.status).send(error.message)
    }
    Logger.error(`[ItemOrganizeController] Unexpected error`, error)
    return res.status(500).send(error.message || 'Unexpected error')
  }

  /**
   * POST: /api/items/:id/split
   * Body: { parts: [{ title: string, sequence?: string, fileInos: string[] }] }
   * The first part keeps this library item; the others become new items.
   *
   * @this {import('../routers/ApiRouter')}
   * @param {import('./LibraryItemController').LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async split(req, res) {
    if (!req.user.isAdminOrUp) {
      Logger.warn(`[ItemOrganizeController] Non-admin user "${req.user.username}" attempted to split an item`)
      return res.sendStatus(403)
    }
    try {
      const result = await itemOrganizer.splitLibraryItem.call(this, req.libraryItem, req.body?.parts)
      res.json(result)
    } catch (error) {
      ItemOrganizeController.sendError(res, error)
    }
  }

  /**
   * POST: /api/items/merge
   * Body: { libraryItemIds: string[] (in order), title?: string }
   * The first item keeps its record; the others are removed after their files are moved.
   *
   * @this {import('../routers/ApiRouter')}
   * @param {import('./LibraryItemController').RequestWithUser} req
   * @param {Response} res
   */
  async merge(req, res) {
    if (!req.user.isAdminOrUp) {
      Logger.warn(`[ItemOrganizeController] Non-admin user "${req.user.username}" attempted to merge items`)
      return res.sendStatus(403)
    }
    const { libraryItemIds, title } = req.body || {}
    if (!Array.isArray(libraryItemIds) || libraryItemIds.length < 2 || libraryItemIds.some((id) => typeof id !== 'string')) {
      return res.status(400).send('Give at least 2 libraryItemIds')
    }
    if (new Set(libraryItemIds).size !== libraryItemIds.length) {
      return res.status(400).send('Duplicate libraryItemIds')
    }

    const found = await Database.libraryItemModel.findAllExpandedWhere({ id: libraryItemIds })
    if (found.length !== libraryItemIds.length) return res.sendStatus(404)
    if (found.some((li) => !req.user.checkCanAccessLibraryItem(li))) return res.sendStatus(403)
    const ordered = libraryItemIds.map((id) => found.find((li) => li.id === id))

    try {
      const result = await itemOrganizer.mergeLibraryItems.call(this, ordered, { title })
      res.json(result)
    } catch (error) {
      ItemOrganizeController.sendError(res, error)
    }
  }

  /**
   * POST: /api/items/:id/move
   * Body: { relPath: string } new folder, relative to the book's library folder, e.g. "Author/Series/Title"
   * Moves the book's folder (or single file, which then gets a folder of its own) and rescans it.
   *
   * @this {import('../routers/ApiRouter')}
   * @param {import('./LibraryItemController').LibraryItemControllerRequest} req
   * @param {Response} res
   */
  async move(req, res) {
    if (!req.user.isAdminOrUp) {
      Logger.warn(`[ItemOrganizeController] Non-admin user "${req.user.username}" attempted to move an item`)
      return res.sendStatus(403)
    }
    try {
      const result = await itemOrganizer.moveLibraryItem.call(this, req.libraryItem, req.body?.relPath)
      res.json(result)
    } catch (error) {
      ItemOrganizeController.sendError(res, error)
    }
  }
}
module.exports = new ItemOrganizeController()
