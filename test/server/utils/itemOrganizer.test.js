const chai = require('chai')
const expect = chai.expect
const itemOrganizer = require('../../../server/utils/itemOrganizer')

describe('itemOrganizer', () => {
  describe('commonDir', () => {
    it('finds the deepest shared folder', () => {
      expect(itemOrganizer.commonDir(['/audiobooks/Author/Book', '/audiobooks/Author/Book'])).to.equal('/audiobooks/Author/Book')
      expect(itemOrganizer.commonDir(['/audiobooks/Author/Series', '/audiobooks/Author'])).to.equal('/audiobooks/Author')
      expect(itemOrganizer.commonDir(['/audiobooks/A/x', '/audiobooks/B/y'])).to.equal('/audiobooks')
    })

    it('does not match partial folder names', () => {
      expect(itemOrganizer.commonDir(['/audiobooks/Book 1', '/audiobooks/Book 10'])).to.equal('/audiobooks')
    })
  })

  describe('planFileName', () => {
    const file = (relPath) => ({ metadata: { filename: relPath.split('/').pop(), relPath } })

    it('keeps the file name when it is free', () => {
      const used = new Set()
      expect(itemOrganizer.planFileName(file('01.mp3'), used)).to.equal('01.mp3')
      expect(used.has('01.mp3')).to.be.true
    })

    it('prefixes the source subfolder on a clash', () => {
      const used = new Set(['01.mp3'])
      expect(itemOrganizer.planFileName(file('CD 2/01.mp3'), used)).to.equal('CD 2 - 01.mp3')
    })

    it('numbers the file when the prefixed name is also taken', () => {
      const used = new Set(['01.mp3'])
      expect(itemOrganizer.planFileName(file('01.mp3'), used)).to.equal('01 (2).mp3')
    })

    it('compares names case-insensitively', () => {
      const used = new Set(['cover.jpg'])
      expect(itemOrganizer.planFileName(file('Cover.JPG'), used)).to.equal('Cover (2).JPG')
    })
  })

  describe('folderNameFromTitle', () => {
    it('removes characters that are not allowed in folder names', () => {
      expect(itemOrganizer.folderNameFromTitle('Book: One?', 'x')).to.equal('Book - One')
    })

    it('falls back when nothing is left', () => {
      expect(itemOrganizer.folderNameFromTitle('???', 'Part 2')).to.equal('Part 2')
      expect(itemOrganizer.folderNameFromTitle('..', 'Part 2')).to.equal('Part 2')
    })
  })

  describe('finalizeBook', () => {
    const fakeItem = (libraryFiles) => {
      const media = { title: 'Old', audioFiles: [], changed() {}, async save() {} }
      return { media, libraryFiles, changed() {}, async save() {} }
    }
    const lf = (ino, fileType) => ({ ino, fileType, metadata: { relPath: ino } })

    it('puts ebook files in the given order, ahead of other files', async () => {
      const item = fakeItem([lf('cover', 'image'), lf('v9', 'ebook'), lf('v1', 'ebook'), lf('v5', 'ebook')])
      await itemOrganizer.finalizeBook(item, ['v1', 'v5', 'v9'], 'Vol. 1-9')
      expect(item.libraryFiles.map((f) => f.ino)).to.deep.equal(['v1', 'v5', 'v9', 'cover'])
      expect(item.media.title).to.equal('Vol. 1-9')
    })

    it('keeps unlisted ebook files after the listed ones, in their old order', async () => {
      const item = fakeItem([lf('b', 'ebook'), lf('a', 'ebook'), lf('c', 'ebook')])
      await itemOrganizer.finalizeBook(item, ['c'])
      expect(item.libraryFiles.map((f) => f.ino)).to.deep.equal(['c', 'b', 'a'])
    })
  })
})
