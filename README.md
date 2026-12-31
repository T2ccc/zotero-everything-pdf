# Everything PDF

[![Listed in Zotero Chinese](https://zotero-chinese.com/badges/listed.svg)](https://zotero-chinese.com/plugins/)

A Zotero plugin that finds missing PDFs already on your computer, using [Everything](https://www.voidtools.com/).

![Matches with a page preview](screenshots/preview.png)

Right-click selected items:

- **Find PDF with Everything** shows each paper next to the PDF it found, with a preview, and imports the ones you confirm. If an item already has a PDF, it checks that first and offers to replace it when it belongs to another paper. Hover over a thumbnail to fan out its pages, or click one to read it full size. If there are several matches you can switch between them, and papers that aren't on your computer can be passed to Zotero's own online full-text search. Your original files stay where they are.
- **Check Attached PDF** shows the PDF attached to each paper and points out the ones that don't seem to belong. It can then look for the right PDF and replace the wrong one, which moves to the paper it belongs to or to Zotero's trash. Nothing changes until you confirm.

![A PDF attached to the wrong paper](screenshots/check.png)

The papers shown are open access, from PLOS.

## Install

Requires Windows, Zotero 10 or 11, and Everything running (not the Lite version).

Download `everything-pdf.xpi` from Releases and drag it into Tools → Plugins in Zotero. In Firefox, right-click the file and choose Save Link As.

The plugin reads the PDFs on your computer once after installation, which took about half a minute for my 2,800 files. After that it only reads new ones.

## Notes

A PDF matches when the title is followed by the first author in its first two pages. Supplements and papers with very short titles are listed under "Needs review", so check the preview before importing them. Scans are found only if the file name contains the title. Cloud-only files and PDFs over 80 MB are skipped. You can change the size limit and add folders to skip in Zotero's settings, under Everything PDF. PDFs already attached to your items are always read.

Nothing leaves your computer unless you click "Search online". The extracted text is cached in `everything-pdf.json` in your Zotero data directory. Every import, replacement, move and trash is recorded in `everything-pdf.log` in the same folder. You can open it or turn it off in the settings.

I've only tested this on my own library, so please open an issue if it gets something wrong.

## License

MIT. Includes [ES](https://github.com/voidtools/ES) by voidtools, also under the MIT License.
