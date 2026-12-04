"""ReportLab's site customization, loaded when ReportLab is first imported."""

from reportlab import rl_config
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont

font_path = (
    "/usr/local/lib/python315.zip/matplotlib/mpl-data/fonts/ttf/GothicA1-Regular.ttf"
)
# The aliases let ReportLab styles request these names with the single bundled face.
for name in ("GothicA1", "GothicA1-Bold", "GothicA1-Italic", "GothicA1-BoldItalic"):
    pdfmetrics.registerFont(TTFont(name, font_path))
pdfmetrics.registerFontFamily(
    "GothicA1",
    normal="GothicA1",
    bold="GothicA1-Bold",
    italic="GothicA1-Italic",
    boldItalic="GothicA1-BoldItalic",
)
rl_config.canvas_basefontname = "GothicA1"
