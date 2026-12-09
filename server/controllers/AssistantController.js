const { Response } = require('express')
const Logger = require('../Logger')
const assistant = require('../utils/assistant')

/**
 * Fork: AI assistant for organizing the library. Admins only.
 */
class AssistantController {
  constructor() {}

  static sendError(res, error) {
    if (error instanceof assistant.AssistantError) {
      return res.status(error.status).send(error.message)
    }
    Logger.error(`[AssistantController] Unexpected error`, error)
    return res.status(500).send(error.message || 'Unexpected error')
  }

  /**
   * POST: /api/assistant/chat
   * Body: { messages: Object[] (conversation without system prompt, last is the user's), context?: { libraryId, libraryItemId, selectedItemIds } }
   * Returns { messages, newMessages, reply, proposals }
   *
   * @param {import('./LibraryItemController').RequestWithUser} req
   * @param {Response} res
   */
  async chat(req, res) {
    if (!req.user.isAdminOrUp) {
      Logger.warn(`[AssistantController] Non-admin user "${req.user.username}" attempted to use the assistant`)
      return res.sendStatus(403)
    }
    try {
      const result = await assistant.chat(req.user, req.body?.messages, req.body?.context || {})
      res.json(result)
    } catch (error) {
      AssistantController.sendError(res, error)
    }
  }

  /**
   * GET: /api/assistant/models
   * Lists the models the configured endpoint offers. Used by the settings page to test the connection.
   *
   * @param {import('./LibraryItemController').RequestWithUser} req
   * @param {Response} res
   */
  async models(req, res) {
    if (!req.user.isAdminOrUp) return res.sendStatus(403)
    try {
      const models = await assistant.listModels()
      res.json({ models })
    } catch (error) {
      AssistantController.sendError(res, error)
    }
  }
}
module.exports = new AssistantController()
