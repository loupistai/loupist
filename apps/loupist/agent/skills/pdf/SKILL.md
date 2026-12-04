---
name: pdf
description: Extract text, assemble pages or generate text PDFs with the offline Python runtime. Scans and visual PDF editing are outside this workflow.
---
# PDF files

Use `run_python` with `pypdf.PdfReader` for page counts and text extraction,
`pypdf.PdfWriter` for page selection, copying, merging and rotation, pdfplumber
for tables and positioned text (verify row/column alignment), and
`reportlab.pdfgen.canvas.Canvas` for new text PDFs. Preserve page locators with
extracted figures. Empty text does not prove an empty page; scans need OCR,
which this runtime cannot perform. Extracted whitespace does not establish table cells.

Keep the original and write a distinct file under `/workspace/outputs/`. Reopen
with `PdfReader` and check page count and searchable text. There is no page
renderer: report that visual layout, image content and glyph appearance were not
verified. Use only fonts already available and suitable for the requested language;
do not claim arbitrary form editing, signature preservation or PDF-to-Word conversion.

Link the saved file. End PDFs made for others with this line in their language:
"Made with AI in Loupist. AI can be wrong. Not a licensed financial adviser."

Figures read with Python or from an attachment's extracted text carry no citation
link: name the file and page, sheet or slide beside each. A UTF-8 text or CSV file up
to 256 KiB can be cited with `workspace_capture`; for a PDF or Office original, ask the
user to add it with Add source, then read the saved Source.

ReportLab canvases, default Platypus paragraph styles (except `Code`), and
unstyled tables default to the bundled `GothicA1` font (aliases: `GothicA1-Bold`,
`GothicA1-Italic`) for Korean (Hangul) and Latin text. Bundled PDF/chart fonts
do not cover Chinese, Japanese Kanji, or Hanja; use Latin labels or offer Word
or Markdown for those scripts. No renderer checks font fallback.
