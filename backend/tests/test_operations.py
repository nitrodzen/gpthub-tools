from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import httpx
import pikepdf
import pytest
from PIL import Image

from app import security
from app.models import ErrorCode, JobFailure
from app.operations import (
    convert_images,
    images_to_pdf,
    merge_pdfs,
    parse_ranges,
    pdf_has_text_layer,
    pdf_to_images,
    split_pdf,
    validated_upscale_png,
)
from app.security import validate_upscale_dimensions


def make_image(path: Path, color: str = "red") -> None:
    Image.new("RGB", (320, 180), color).save(path)


def make_pdf(path: Path, pages: int) -> None:
    document = pikepdf.Pdf.new()
    for _ in range(pages):
        document.add_blank_page(page_size=(595, 842))
    document.save(path)


def item(path: Path) -> dict:
    return {"path": str(path), "original": path.name, "content_type": "application/octet-stream"}


def test_parse_ranges() -> None:
    assert parse_ranges("1-3, 5, 8-10", 10) == [(0, 2), (4, 4), (7, 9)]
    with pytest.raises(JobFailure) as failure:
        parse_ranges("0-2", 10)
    assert failure.value.code == ErrorCode.INVALID_FILE


def test_image_conversion_and_images_to_pdf(tmp_path: Path) -> None:
    source = tmp_path / "photo.png"
    make_image(source)
    output = tmp_path / "output"
    output.mkdir()
    converted = convert_images(
        [item(source)], output, {"format": "webp", "quality": 80, "maxWidth": 120}
    )
    assert converted.suffix == ".webp"
    with Image.open(converted) as result:
        assert result.width == 120
    pdf = images_to_pdf(
        [item(source)], output, {"pageSize": "a4", "orientation": "auto", "margin": 10}
    )
    with pikepdf.open(pdf) as document:
        assert len(document.pages) == 1


def test_merge_and_split_pdf(tmp_path: Path) -> None:
    first = tmp_path / "first.pdf"
    second = tmp_path / "second.pdf"
    make_pdf(first, 2)
    make_pdf(second, 1)
    output = tmp_path / "output"
    output.mkdir()
    merged = merge_pdfs([item(first), item(second)], output)
    with pikepdf.open(merged) as document:
        assert len(document.pages) == 3
    split = split_pdf([item(merged)], output, {"mode": "ranges", "ranges": "1-2,3"})
    assert split.suffix == ".zip"


def test_split_batch_each_page_with_same_names(tmp_path: Path) -> None:
    source = tmp_path / "Лист.pdf"
    make_pdf(source, 2)
    result = split_pdf([item(source)] * 20, tmp_path, {"mode": "each"})
    with ZipFile(result) as archive:
        assert archive.namelist() == [
            f"{index:02d}-Лист-pages-{page}-{page}_{page}.pdf"
            for index in range(1, 21)
            for page in (1, 2)
        ]
        for name in archive.namelist():
            with pikepdf.open(BytesIO(archive.read(name))) as document:
                assert len(document.pages) == 1


def test_split_batch_ranges_validated_before_writing(tmp_path: Path) -> None:
    first = tmp_path / "first.pdf"
    second = tmp_path / "second.pdf"
    make_pdf(first, 3)
    make_pdf(second, 2)
    files = [item(first), item(second)]
    with pytest.raises(JobFailure) as failure:
        split_pdf(files, tmp_path, {"mode": "ranges", "ranges": "1-3"})
    assert failure.value.details == {"pdfIndex": 2, "pageCount": 2}
    assert set(tmp_path.iterdir()) == {first, second}
    result = split_pdf(files, tmp_path, {"mode": "ranges", "ranges": "1-2,2"})
    with ZipFile(result) as archive:
        assert archive.namelist() == [
            "01-first-pages-1-2_1.pdf", "01-first-pages-2-2_2.pdf",
            "02-second-pages-1-2_1.pdf", "02-second-pages-2-2_2.pdf",
        ]
    result = split_pdf([item(first)], tmp_path, {"ranges": "1-3"})
    assert result.name == "pages-1-3_1.pdf"


def test_split_batch_limits_total_selected_pages(tmp_path: Path) -> None:
    source = tmp_path / "book.pdf"
    make_pdf(source, 126)
    with pytest.raises(JobFailure) as failure:
        split_pdf([item(source)] * 2, tmp_path, {"mode": "each"})
    assert failure.value.code == ErrorCode.PDF_TOO_MANY_PAGES
    assert list(tmp_path.iterdir()) == [source]


def test_pdf_to_images_batch(tmp_path: Path) -> None:
    first = tmp_path / "Каталог.pdf"
    other = tmp_path / "лист.pdf"
    with pikepdf.Pdf.new() as pdf:
        pdf.add_blank_page(page_size=(72, 36))
        pdf.save(other)
        pdf.add_blank_page(page_size=(36, 72))
        pdf.save(first)
    files = [item(first)] + [item(other) for _ in range(19)]
    result = pdf_to_images(files, tmp_path, {"format": "jpg", "dpi": 300})
    assert result.name == "pdf-pages.zip"
    with ZipFile(result) as archive:
        assert archive.namelist() == [
            "01-Каталог-page-001.jpg",
            "01-Каталог-page-002.jpg",
            *(f"{index:02d}-лист-page-001.jpg" for index in range(2, 21)),
        ]
        for index, name in enumerate(archive.namelist()):
            with Image.open(BytesIO(archive.read(name))) as image:
                assert image.format == "JPEG"
                assert image.size == ((150, 300) if index == 1 else (300, 150))
                image.load()


def test_pdf_to_images_single_document(tmp_path: Path) -> None:
    source = tmp_path / "file.pdf"
    make_pdf(source, 1)
    result = pdf_to_images([item(source)], tmp_path, {})
    assert result.name == "page-001.png"
    with Image.open(result) as image:
        assert image.format == "PNG"
    make_pdf(source, 2)
    result = pdf_to_images([item(source)], tmp_path, {"format": "webp"})
    with ZipFile(result) as archive:
        assert archive.namelist() == ["page-001.webp", "page-002.webp"]


def test_pdf_to_images_batch_page_limit(tmp_path: Path) -> None:
    source = tmp_path / "book.pdf"
    make_pdf(source, 126)
    with pytest.raises(JobFailure) as failure:
        pdf_to_images([item(source), item(source)], tmp_path, {})
    assert failure.value.code == ErrorCode.PDF_TOO_MANY_PAGES
    assert list(tmp_path.iterdir()) == [source]


def test_blank_pdf_has_no_text_layer(tmp_path: Path) -> None:
    source = tmp_path / "scan.pdf"
    make_pdf(source, 2)
    assert pdf_has_text_layer(source) is False


def test_upscale_response_must_be_a_real_png() -> None:
    error = httpx.Response(
        200,
        json={"status_code": 500, "detail": "CUDA out of memory"},
    )
    with pytest.raises(JobFailure) as failure:
        validated_upscale_png(error, (1280, 720))
    assert failure.value.code == ErrorCode.IMAGE_TOO_LARGE

    buffer = BytesIO()
    Image.new("RGB", (1280, 720), "white").save(buffer, "PNG")
    response = httpx.Response(200, content=buffer.getvalue(), headers={"content-type": "image/png"})
    assert validated_upscale_png(response, (1280, 720)).startswith(b"\x89PNG")


def test_upscale_dimensions_are_limited_before_queueing(tmp_path: Path, monkeypatch) -> None:
    source = tmp_path / "large.png"
    make_image(source)
    monkeypatch.setattr("app.security.MAX_UPSCALE_OUTPUT_PIXELS", 100)
    with pytest.raises(JobFailure) as failure:
        validate_upscale_dimensions(source, 4)
    assert failure.value.code == ErrorCode.IMAGE_TOO_LARGE


def test_default_upscale_output_limit_matches_the_public_client() -> None:
    assert security.MAX_UPSCALE_OUTPUT_PIXELS == 200_000_000


@pytest.mark.asyncio
async def test_scanner_readiness_uses_a_short_probe(monkeypatch) -> None:
    monkeypatch.setattr(security, "_scanner_ready_sync", lambda: True)
    assert await security.scanner_ready() is True

    monkeypatch.setattr(security, "_scanner_ready_sync", lambda: False)
    assert await security.scanner_ready() is False
