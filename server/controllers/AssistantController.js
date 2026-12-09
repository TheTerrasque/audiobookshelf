const { Response } = require('express')
const Logger = require('../Logger')
const crypto = require('crypto')
const Database = require('../Database')
const assistant = require('../utils/assistant')

/** Chat jobs by id, kept in memory: { id, userId, status, tools, result, error, errorStatus, startedAt, finishedAt } */
const jobs = new Map()
const FINISHED_JOB_TTL = 15 * 60 * 1000
const MAX_JOBS = 100

function pruneJobs() {
  const now = Date.now()
  for (const [id, job] of jobs) {
    if (job.finishedAt && now - job.finishedAt > FINISHED_JOB_TTL) jobs.delete(id)
  }
  // Oldest first (Map keeps insertion order)
  for (const id of jobs.keys()) {
    if (jobs.size < MAX_JOBS) break
    jobs.delete(id)
  }
}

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
   * Body: { messages: Object[] (conversation without system prompt, last is the user's), context?: { libraryId, libraryItemId, itemIsPlaying, selectedItemIds } }
   * Starts the chat in the background and returns 202 { jobId } at once, so a reverse proxy's
   * read timeout (nginx: 60s) can't cut off a long tool loop. Poll GET /api/assistant/chat/:jobId.
   *
   * @param {import('./LibraryItemController').RequestWithUser} req
   * @param {Response} res
   */
  async chat(req, res) {
    if (!req.user.isAdminOrUp) {
      Logger.warn(`[AssistantController] Non-admin user "${req.user.username}" attempted to use the assistant`)
      return res.sendStatus(403)
    }
    if (!assistant.isConfigured(Database.serverSettings)) return res.status(404).send('The assistant is not set up')

    pruneJobs()
    const job = { id: crypto.randomUUID(), userId: req.user.id, status: 'running', tools: [], result: null, error: null, errorStatus: null, startedAt: Date.now(), finishedAt: null }
    jobs.set(job.id, job)
    assistant
      .chat(req.user, req.body?.messages, req.body?.context || {}, (toolName) => job.tools.push(toolName))
      .then((result) => {
        job.status = 'done'
        job.result = result
      })
      .catch((error) => {
        if (!(error instanceof assistant.AssistantError)) Logger.error(`[AssistantController] Unexpected error`, error)
        job.status = 'error'
        job.error = error.message || 'Unexpected error'
        job.errorStatus = error instanceof assistant.AssistantError ? error.status : 500
      })
      .finally(() => {
        job.finishedAt = Date.now()
      })
    res.status(202).json({ jobId: job.id })
  }

  /**
   * GET: /api/assistant/chat/:jobId
   * Returns { status: 'running', tools } while the model works, then { status: 'done', result: { messages, newMessages, reply, proposals } }
   * or { status: 'error', error, errorStatus }. Jobs are kept for 15 minutes after they finish.
   *
   * @param {import('./LibraryItemController').RequestWithUser} req
   * @param {Response} res
   */
  async chatStatus(req, res) {
    if (!req.user.isAdminOrUp) return res.sendStatus(403)
    const job = jobs.get(req.params.jobId)
    if (!job || job.userId !== req.user.id) return res.status(404).send('This assistant request is gone (the server may have restarted). Send your message again.')
    if (job.status === 'running') return res.json({ status: 'running', tools: job.tools })
    if (job.status === 'error') return res.json({ status: 'error', error: job.error, errorStatus: job.errorStatus })
    res.json({ status: 'done', result: job.result })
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
