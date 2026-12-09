const chai = require('chai')
const expect = chai.expect
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('../../../server/libs/fsExtra')
const Database = require('../../../server/Database')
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

  describe('cleanRelPath', () => {
    it('cleans each folder name and joins with /', () => {
      expect(itemOrganizer.cleanRelPath(' Author A / Series: One /01 - Book? ')).to.equal('Author A/Series - One/01 - Book')
      expect(itemOrganizer.cleanRelPath('Author\\Book')).to.equal('Author/Book')
    })

    it('rejects empty paths and . or ..', () => {
      for (const bad of ['', '  /  ', '../outside', 'Author/./Book', null]) {
        expect(() => itemOrganizer.cleanRelPath(bad)).to.throw(itemOrganizer.OrganizeError)
      }
    })
  })

  describe('planMove', () => {
    let root, libStub, itemStub
    const book = (relPath, extra = {}) => ({ id: 'li1', isBook: true, libraryId: 'lib1', libraryFolderId: 'f1', media: { title: 'Book' }, path: Path.posix.join(root, relPath), relPath, isFile: false, ...extra })

    beforeEach(async () => {
      root = (await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-move-'))).split(Path.sep).join('/')
      await fs.ensureDir(Path.join(root, 'Author/Book'))
      await fs.ensureDir(Path.join(root, 'Author/Other Book'))
      libStub = sinon.stub(Database, 'libraryModel').get(() => ({ findByPk: async () => ({ libraryFolders: [{ id: 'f1', path: root }] }) }))
      itemStub = sinon.stub(Database, 'libraryItemModel').get(() => ({ findOne: async ({ where }) => (where.path === Path.posix.join(root, 'Author/Other Book') ? { id: 'li2' } : null) }))
    })
    afterEach(async () => {
      libStub.restore()
      itemStub.restore()
      await fs.remove(root)
    })

    it('plans a move to a new folder', async () => {
      const plan = await itemOrganizer.planMove(book('Author/Book'), 'Author/Series/01 - Book')
      expect(plan.target).to.equal(Path.posix.join(root, 'Author/Series/01 - Book'))
      expect(plan.oldRelPath).to.equal('Author/Book')
      expect(plan.unchanged).to.be.false
    })

    it('reports a move to the same folder as unchanged', async () => {
      expect((await itemOrganizer.planMove(book('Author/Book'), 'Author/Book')).unchanged).to.be.true
    })

    it('refuses an existing folder, its own subfolder, or a folder inside another book', async () => {
      for (const target of ['Author/Other Book', 'Author/Book/Sub', 'Author/Other Book/Inside']) {
        let error
        try {
          await itemOrganizer.planMove(book('Author/Book'), target)
        } catch (e) {
          error = e
        }
        expect(error, target).to.be.instanceOf(itemOrganizer.OrganizeError)
      }
    })
  })

  describe('restoreFileState', () => {
    const fakeItem = (audioFiles, libraryFiles = []) => {
      const media = { title: 'Book', audioFiles, chapters: [{ id: 0, start: 0, end: 1, title: 'scanned' }], changed() {}, async save() {} }
      return { media, libraryFiles, changed() {}, async save() {} }
    }
    const before = {
      audio: new Map([
        ['a', { index: 2, exclude: false, manuallyVerified: true }],
        ['b', { index: 1, exclude: false, manuallyVerified: true }],
        ['ad', { index: -1, exclude: true, manuallyVerified: true }]
      ]),
      ebookInos: ['e2', 'e1'],
      chapters: [{ id: 0, start: 0, end: 5, title: 'Custom' }]
    }

    it('puts back the order, exclusions, chapters and ebook order after a rescan', async () => {
      const item = fakeItem(
        [
          { ino: 'a', index: 1, duration: 2 },
          { ino: 'ad', index: 2, duration: 1 },
          { ino: 'b', index: 3, duration: 3 }
        ],
        [
          { ino: 'e1', fileType: 'ebook' },
          { ino: 'img', fileType: 'image' },
          { ino: 'e2', fileType: 'ebook' }
        ]
      )
      await itemOrganizer.restoreFileState(item, before)
      expect(item.media.audioFiles.map((af) => af.ino)).to.deep.equal(['b', 'a', 'ad'])
      expect(item.media.audioFiles.find((af) => af.ino === 'ad').exclude).to.be.true
      expect(item.media.duration).to.equal(5)
      expect(item.media.chapters[0].title).to.equal('Custom')
      expect(item.libraryFiles.map((lf) => lf.ino)).to.deep.equal(['e2', 'e1', 'img'])
    })

    it('keeps the scan when the files are not the same', async () => {
      const item = fakeItem([{ ino: 'new', index: 1, duration: 2 }])
      await itemOrganizer.restoreFileState(item, before)
      expect(item.media.chapters[0].title).to.equal('scanned')
    })
  })
})
