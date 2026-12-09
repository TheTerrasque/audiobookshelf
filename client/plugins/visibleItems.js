/**
 * Fork: book cards register here so the assistant knows which books are on screen.
 * Imported directly by components (not a Nuxt plugin). Not reactive on purpose:
 * hundreds of cards mount and unmount while scrolling.
 */
const cards = new Set()

export function registerCard(card) {
  cards.add(card)
}

export function unregisterCard(card) {
  cards.delete(card)
}

/**
 * Books whose cards are at least partly inside the window, top to bottom, left to right.
 * A collapsed series card counts as its books.
 *
 * @param {number} max
 * @returns {{id:string, seriesName?:string}[]}
 */
export function visibleItems(max = 100) {
  const width = window.innerWidth
  const height = window.innerHeight
  const found = []
  for (const card of cards) {
    const el = card.$el
    const item = card.libraryItem
    if (!el || !el.isConnected) {
      cards.delete(card)
      continue
    }
    if (!item || item.mediaType !== 'book') continue
    const rect = el.getBoundingClientRect()
    if (!rect.width || rect.bottom <= 0 || rect.right <= 0 || rect.top >= height || rect.left >= width) continue
    // Cards inside a hidden panel or behind a modal still have a box; skip ones that are not displayed
    if (el.offsetParent === null) continue
    found.push({ item, top: Math.round(rect.top), left: rect.left })
  }
  found.sort((a, b) => a.top - b.top || a.left - b.left)

  const result = []
  const seen = new Set()
  for (const { item } of found) {
    const series = item.collapsedSeries
    const entries = series ? (series.libraryItemIds || []).map((id) => ({ id, seriesName: series.name })) : [{ id: item.id }]
    for (const entry of entries) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      result.push(entry)
      if (result.length >= max) return result
    }
  }
  return result
}
