"""Render and validate Korean chart and PDF text inside the pinned WASI worker."""

from io import BytesIO
import os
from pathlib import Path
import warnings


def check_chart():
    # The runtime must resolve its font even when it cannot write its font cache.
    os.environ["MPLCONFIGDIR"] = "/workspace"
    with warnings.catch_warnings():
        warnings.filterwarnings("error", message=r"Glyph .* missing from font")
        from matplotlib import rc_context, rcParams

        assert rcParams["font.family"] == ["sans-serif"]
        assert rcParams["font.sans-serif"][:2] == ["Gothic A1", "DejaVu Sans"]
        assert rcParams["axes.unicode_minus"] is False
        render_chart()

        import seaborn

        with rc_context():
            seaborn.set_theme(font="Gothic A1")
            assert rcParams["font.family"] == ["Gothic A1"]
            render_chart()


def render_chart():
    from matplotlib import font_manager, get_data_path, pyplot as plt
    from matplotlib.ft2font import FT2Font
    from matplotlib.ticker import PercentFormatter
    from PIL import Image

    figure, axes = plt.subplots()
    axes.plot([1, 2], [-12.3, 0], label="삼성전자")
    title = axes.set_title("삼성전자 영업이익 (억원)")
    x_label = axes.set_xlabel("분기")
    y_label = axes.set_ylabel("전년 대비 증감률")
    axes.set_yticks([-12.3, 0])
    axes.yaxis.set_major_formatter(PercentFormatter(xmax=100, decimals=1))
    legend_labels = axes.legend().get_texts()
    output = BytesIO()
    figure.savefig(output, format="png")
    tick_labels = axes.get_yticklabels()
    assert "-12.3%" in [label.get_text() for label in tick_labels]

    font = Path(get_data_path()) / "fonts/ttf/GothicA1-Regular.ttf"
    charmap = FT2Font(font).get_charmap()
    assert all(charmap.get(codepoint, 0) for codepoint in range(0xAC00, 0xD7A4))
    labels = [title, x_label, y_label, *legend_labels, *tick_labels]
    for label in labels:
        resolved = font_manager.findfont(
            label.get_fontproperties(), fallback_to_default=False
        )
        assert Path(resolved) == font, resolved
        assert all(charmap.get(ord(char), 0) for char in label.get_text())
    assert charmap.get(ord("−"), 0)

    with Image.open(output) as png:
        left, bottom, right, top = title.get_window_extent().extents
        title_pixels = png.crop((left, png.height - top, right, png.height - bottom))
        assert any(low < high for low, high in title_pixels.convert("RGB").getextrema())
    plt.close(figure)


def check_pdf():
    from fontTools.ttLib import TTFont
    from pypdf import PdfReader
    from reportlab.pdfgen.canvas import Canvas

    output = BytesIO()
    text = "삼성전자 실적 요약 — 매출 79.1조원, -3.2%"
    pdf = Canvas(output)
    pdf.drawString(72, 720, text)
    pdf.save()
    page = PdfReader(output).pages[0]
    assert page.extract_text().strip() == text

    active_font = None
    text_runs = page.get_contents().operations
    for operands, operator in text_runs:
        if operator == b"Tf":
            active_font = page["/Resources"]["/Font"][operands[0]]
        if operator == b"Tj":
            break
    else:
        raise AssertionError("No PDF text operator")
    assert active_font["/Subtype"] == "/TrueType"
    assert active_font["/BaseFont"].endswith("+GothicA1-Regular")
    assert active_font["/ToUnicode"].get_data()
    embedded = active_font["/FontDescriptor"]["/FontFile2"].get_data()
    with TTFont(BytesIO(embedded)) as subset:
        # ReportLab embeds the subset with a byte-indexed Macintosh cmap and
        # maps those same bytes to Unicode in the PDF's ToUnicode stream.
        charmap = subset["cmap"].getcmap(1, 0).cmap
        codes = operands[0].original_bytes
        assert len(codes) == len(text)
        assert all(subset.getGlyphID(charmap[code]) > 0 for code in codes)


def check_platypus():
    from pypdf import PdfReader
    from reportlab.lib.fonts import tt2ps
    from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
    from reportlab.pdfbase.pdfmetrics import getFont
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Table, TableStyle

    assert tt2ps("GothicA1", 1, 0) == "GothicA1-Bold"
    assert tt2ps("GothicA1", 0, 1) == "GothicA1-Italic"
    assert tt2ps("GothicA1", 1, 1) == "GothicA1-BoldItalic"
    styles = getSampleStyleSheet()
    face_name = getFont("GothicA1").face.name
    assert all(
        getFont(style.fontName).face.name == face_name
        for name, style in styles.byName.items()
        if isinstance(style, ParagraphStyle) and name != "Code"
    )
    assert styles["Code"].fontName == "Courier"
    output = BytesIO()
    header = Table(
        [["구분", "영업이익"]],
        style=TableStyle([("FONTNAME", (0, 0), (-1, 0), "GothicA1-Bold")]),
    )
    SimpleDocTemplate(output).build(
        [
            Paragraph(
                "실적 <b>요약</b> <i>추이</i> <b><i>전망</i></b>", styles["Normal"]
            ),
            header,
            Table([["삼성전자", "억원"]]),
        ]
    )
    text = PdfReader(output).pages[0].extract_text()
    for label in ["실적 요약 추이 전망", "구분", "영업이익", "삼성전자", "억원"]:
        assert label in text, text


check_chart()
check_pdf()
check_platypus()
print("korean-font-smoke-ok")
