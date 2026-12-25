from __future__ import annotations

import asyncio
import base64
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import uuid
import zipfile
from contextlib import ExitStack, closing
from io import BytesIO
from pathlib import Path
from typing import Any

import httpx
import pikepdf
import pypdfium2 as pdfium
from pdf2docx import Converter
from PIL import Image, ImageOps
from pillow_heif import register_heif_opener

from .config import settings
from .image_batch import first_copies, reuse_output
from .models import ErrorCode, JobFailure, JobWarning, Operation
from .office_operations import OperationResult

register_heif_opener()

MIME_BY_SUFFIX = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".zip": "application/zip",
    ".txt": "text/plain; charset=utf-8",
}


async def terminate_office_process(process: asyncio.subprocess.Process) -> None:
    if process.returncode is not None:
        return
    try:
        if os.name == "posix":
            os.killpg(process.pid, signal.SIGKILL)
        else:
            process.kill()
    except ProcessLookupError:
        pass
    await process.wait()


async def run_office_isolated(
    operation: Operation,
    files: list[dict[str, Any]],
    output_dir: Path,
    options: dict[str, Any],
) -> OperationResult:
    identifier = uuid.uuid4().hex
    control_path = output_dir / f".office-control-{identifier}.json"
    response_path = output_dir / f".office-result-{identifier}.json"
    control_path.write_text(
        json.dumps(
            {
                "operation": operation.value,
                "files": files,
                "outputDir": str(output_dir),
                "options": options,
                "timeoutSeconds": settings.job_timeout_seconds,
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    process_kwargs: dict[str, Any] = {}
    if os.name == "posix":
        process_kwargs["start_new_session"] = True
    else:
        process_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    process: asyncio.subprocess.Process | None = None
    try:
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "app.office_runner",
            str(control_path),
            str(response_path),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            **process_kwargs,
        )
        try:
            async with asyncio.timeout(settings.job_timeout_seconds):
                return_code = await process.wait()
        except TimeoutError as exc:
            await terminate_office_process(process)
            raise JobFailure(ErrorCode.TIMEOUT, "Office conversion timed out") from exc
        except asyncio.CancelledError:
            await terminate_office_process(process)
            raise
        if not response_path.is_file():
            raise JobFailure(
                ErrorCode.OFFICE_CONVERSION_FAILED,
                "The isolated Office converter did not return a result",
                {"exitCode": return_code},
            )
        try:
            payload = json.loads(response_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise JobFailure(
                ErrorCode.OFFICE_CONVERSION_FAILED,
                "The isolated Office converter returned invalid data",
            ) from exc
        if not payload.get("ok"):
            error = payload.get("error") or {}
            try:
                code = ErrorCode(error.get("code"))
            except ValueError:
                code = ErrorCode.OFFICE_CONVERSION_FAILED
            raise JobFailure(
                code,
                str(error.get("message") or "The Office file could not be converted"),
                error.get("details") if isinstance(error.get("details"), dict) else None,
            )
        try:
            result_path = Path(payload["path"]).resolve(strict=True)
            expected_root = output_dir.resolve(strict=True)
            warnings = [JobWarning.model_validate(item) for item in payload.get("warnings", [])]
        except (KeyError, OSError, TypeError, ValueError) as exc:
            raise JobFailure(
                ErrorCode.OFFICE_CONVERSION_FAILED,
                "The isolated Office converter returned an invalid result",
            ) from exc
        if expected_root not in result_path.parents:
            raise JobFailure(
                ErrorCode.OFFICE_CONVERSION_FAILED,
                "The isolated Office converter returned an invalid path",
            )
        return OperationResult(result_path, warnings)
    finally:
        if process is not None and process.returncode is None:
            await terminate_office_process(process)
        control_path.unlink(missing_ok=True)
        response_path.unlink(missing_ok=True)


def clean_stem(name: str) -> str:
    stem = Path(name).stem
    cleaned = re.sub(r"[^\w.-]+", "_", stem, flags=re.UNICODE).strip("._")
    return cleaned[:80] or "result"


def image_extension(fmt: str) -> str:
    return {"jpeg": ".jpg", "jpg": ".jpg", "png": ".png", "webp": ".webp"}.get(fmt, ".png")


def image_save_format(fmt: str) -> str:
    return {"jpeg": "JPEG", "jpg": "JPEG", "png": "PNG", "webp": "WEBP"}.get(fmt, "PNG")


def save_image(image: Image.Image, destination: Path, fmt: str, quality: int = 100) -> None:
    output_format = image_save_format(fmt)
    if output_format == "JPEG":
        if image.mode in {"RGBA", "LA"}:
            background = Image.new("RGB", image.size, "white")
            background.paste(image, mask=image.getchannel("A"))
            image = background
        else:
            image = image.convert("RGB")
        image.save(destination, output_format, quality=quality, optimize=True, progressive=True)
    elif output_format == "WEBP":
        image.save(destination, output_format, quality=quality, method=5)
    else:
        image.save(destination, output_format, optimize=True, compress_level=9)


def package_outputs(
    output_dir: Path, outputs: list[Path], archive_name: str = "results.zip"
) -> Path:
    if len(outputs) == 1:
        return outputs[0]
    archive = output_dir / archive_name
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zipped:
        for path in outputs:
            zipped.write(path, arcname=path.name)
    for path in outputs:
        path.unlink(missing_ok=True)
    return archive


def ensure_result_limit(path: Path) -> None:
    if path.stat().st_size > settings.max_result_bytes:
        path.unlink(missing_ok=True)
        raise JobFailure(ErrorCode.RESULT_TOO_LARGE, "The generated result is too large")


def validated_upscale_png(response: httpx.Response, expected_size: tuple[int, int]) -> bytes:
    content_type = response.headers.get("content-type", "").lower()
    looks_like_json = "json" in content_type or response.content.lstrip().startswith(b"{")
    if response.status_code >= 400 or looks_like_json:
        detail = ""
        if looks_like_json:
            try:
                detail = str(response.json().get("detail", ""))
            except Exception:
                pass
        code = (
            ErrorCode.IMAGE_TOO_LARGE
            if "out of memory" in detail.lower()
            else ErrorCode.UPSTREAM_ERROR
        )
        message = (
            "The image is too large for the upscaling service"
            if code is ErrorCode.IMAGE_TOO_LARGE
            else "The upscaling service returned an error"
        )
        raise JobFailure(code, message)

    content = response.content
    is_png = (
        len(content) >= 32
        and content.startswith(b"\x89PNG\r\n\x1a\n")
        and content[12:16] == b"IHDR"
        and content[-8:-4] == b"IEND"
    )
    if not is_png:
        raise JobFailure(
            ErrorCode.UPSTREAM_ERROR,
            "The upscaling service returned invalid image data",
        )
    actual_size = (int.from_bytes(content[16:20], "big"), int.from_bytes(content[20:24], "big"))
    if actual_size != expected_size:
        raise JobFailure(
            ErrorCode.UPSTREAM_ERROR,
            "The upscaling service returned an image with unexpected dimensions",
            {"expected": list(expected_size), "actual": list(actual_size)},
        )
    return content


def convert_images(files: list[dict[str, Any]], output_dir: Path, options: dict[str, Any]) -> Path:
    fmt = str(options.get("format", "webp")).lower()
    if fmt not in {"jpg", "jpeg", "png", "webp"}:
        raise JobFailure(ErrorCode.UNSUPPORTED_FORMAT, "Unsupported output image format")
    quality = max(1, min(100, int(options.get("quality", 100))))
    max_width = max(0, int(options.get("maxWidth", 0) or 0))
    max_height = max(0, int(options.get("maxHeight", 0) or 0))
    outputs: list[Path] = []
    for index, item in enumerate(files, 1):
        with Image.open(item["path"]) as source:
            image = ImageOps.exif_transpose(source)
            image.load()
            if max_width or max_height:
                width_limit = max_width or image.width
                height_limit = max_height or image.height
                if image.width > width_limit or image.height > height_limit:
                    image.thumbnail((width_limit, height_limit), Image.Resampling.LANCZOS)
            destination = (
                output_dir / f"{clean_stem(item['original'])}_{index}{image_extension(fmt)}"
            )
            save_image(image, destination, fmt, quality)
            outputs.append(destination)
    return package_outputs(output_dir, outputs, "converted-images.zip")


def _missing_face(filename: str) -> JobWarning:
    return JobWarning(
        code="FACE_NOT_FOUND",
        message=(
            "No face detected in this image; the selected enhancement "
            "was applied without face reconstruction."
        ),
        details={"file": filename},
    )


def _save_ai_output(data: bytes, destination: Path, fmt: str, options: dict) -> None:
    if fmt == "png":
        destination.write_bytes(data)
    else:
        with Image.open(BytesIO(data)) as image:
            save_image(image, destination, fmt, int(options.get("quality", 100)))


async def upscale(
    files: list[dict[str, Any]],
    output_dir: Path,
    options: dict[str, Any],
    warnings: list[JobWarning] | None = None,
) -> Path:
    scale = int(options.get("scale", 2))
    if scale not in {1, 2, 4}:
        raise JobFailure(ErrorCode.INVALID_FILE, "Upscale factor must be 2 or 4")
    fmt = str(options.get("format", "jpeg")).lower()
    if fmt not in {"jpg", "jpeg", "png", "webp"}:
        raise JobFailure(ErrorCode.UNSUPPORTED_FORMAT, "Unsupported output image format")
    copies = await asyncio.to_thread(first_copies, files)
    no_face: set[int] = set()
    outputs: list[Path] = []
    timeout = httpx.Timeout(settings.job_timeout_seconds, connect=30)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
        for index, item in enumerate(files, 1):
            destination = output_dir / (
                f"upscaled_{clean_stem(item['original'])}_{index}{image_extension(fmt)}"
            )
            previous = copies[index - 1]
            if previous is not None:
                reuse_output(outputs[previous], destination)
                if previous in no_face and warnings is not None:
                    warnings.append(_missing_face(item["original"]))
                outputs.append(destination)
                continue
            with Image.open(item["path"]) as source_image:
                width, height = source_image.size
                if scale == 1 and not options.get("faceRestoration") and int(
                    options.get("strength", 100)
                ) == 0:
                    # At zero blend the native-size clean model returns the
                    # oriented input exactly, including its original alpha.
                    image = ImageOps.exif_transpose(source_image).convert("RGBA")
                    image.info.clear()
                    if fmt == "png":
                        image.save(destination, format="PNG")
                    else:
                        save_image(image, destination, fmt, int(options.get("quality", 100)))
                    image.close()
                    outputs.append(destination)
                    continue
                if source_image.format == "TIFF":
                    # The TIFF decoder may apply orientation during load.
                    width, height = ImageOps.exif_transpose(source_image).size
                elif source_image.getexif().get(274) in (5, 6, 7, 8):
                    width, height = height, width
                expected_size = (width * scale, height * scale)
            with Path(item["path"]).open("rb") as source:
                response = await client.post(
                    (settings.enhance_url or settings.upscale_url)
                    if scale == 1 and not options.get("faceRestoration", 0)
                    else settings.upscale_url,
                    files={
                        "file": (
                            item["original"],
                            source,
                            item.get("content_type") or "application/octet-stream",
                        )
                    },
                    data={
                        "scale": str(scale),
                        "format": "png",
                        "model": str(options.get("model", "standard")),
                        "strength": str(options.get("strength", 100)),
                        "face_restoration": str(options.get("faceRestoration", 0)),
                    },
                )
            data = validated_upscale_png(response, expected_size)
            if (
                options.get("faceRestoration", 0)
                and response.headers.get("x-faces-restored") == "0"
                and warnings is not None
            ):
                no_face.add(index - 1)
                warnings.append(_missing_face(item["original"]))
            await response.aclose()
            del response
            _save_ai_output(data, destination, fmt, options)
            del data
            outputs.append(destination)
    return package_outputs(output_dir, outputs, "upscaled-images.zip")


async def remove_background(
    files: list[dict[str, Any]], output_dir: Path, options: dict[str, Any]
) -> Path:
    fmt = str(options.get("format", "png")).lower()
    if fmt not in {"png", "webp"}:
        raise JobFailure(ErrorCode.UNSUPPORTED_FORMAT, "Background removal supports PNG and WebP")
    copies = await asyncio.to_thread(first_copies, files)
    outputs: list[Path] = []
    timeout = httpx.Timeout(settings.job_timeout_seconds, connect=30)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
        for index, item in enumerate(files, 1):
            destination = output_dir / (
                f"no-background_{clean_stem(item['original'])}_{index}{image_extension(fmt)}"
            )
            previous = copies[index - 1]
            if previous is not None:
                reuse_output(outputs[previous], destination)
                outputs.append(destination)
                continue
            with Path(item["path"]).open("rb") as source:
                response = await client.post(
                    settings.background_url,
                    files={
                        "file": (
                            item["original"],
                            source,
                            item.get("content_type") or "application/octet-stream",
                        )
                    },
                    data={"preset": str(options.get("backgroundPreset", "fast"))},
                )
            if response.status_code >= 400:
                raise JobFailure(
                    ErrorCode.UPSTREAM_ERROR, "The background removal service returned an error"
                )
            try:
                payload = response.json()
                image_bytes = base64.b64decode(payload["result_image"], validate=True)
            except Exception as exc:
                raise JobFailure(
                    ErrorCode.UPSTREAM_ERROR, "The background removal response was invalid"
                ) from exc
            del response, payload
            _save_ai_output(image_bytes, destination, fmt, options)
            del image_bytes
            outputs.append(destination)
    return package_outputs(output_dir, outputs, "background-removed.zip")


def pdf_has_text_layer(path: Path) -> bool:
    try:
        document = pdfium.PdfDocument(str(path))
        pages_with_text = 0
        total_chars = 0
        for page in document:
            text_page = page.get_textpage()
            text = text_page.get_text_bounded().strip()
            count = len(text)
            total_chars += count
            if count >= 20:
                pages_with_text += 1
        required_pages = max(1, (len(document) + 1) // 2)
        return total_chars >= 50 and pages_with_text >= required_pages
    except Exception as exc:
        raise JobFailure(ErrorCode.INVALID_FILE, "The PDF could not be read") from exc


def convert_documents(
    files: list[dict[str, Any]], output_dir: Path, options: dict[str, Any]
) -> Path:
    outputs: list[Path] = []
    for index, item in enumerate(files, 1):
        source = Path(item["path"])
        suffix = source.suffix.lower()
        stem = clean_stem(item["original"])
        if suffix == ".pdf":
            if not pdf_has_text_layer(source):
                raise JobFailure(
                    ErrorCode.PDF_NO_TEXT_LAYER,
                    "No text layer was found. Converting scanned PDFs to Word is not supported.",
                )
            destination = output_dir / f"{stem}_{index}.docx"
            converter = Converter(str(source))
            try:
                converter.convert(str(destination), start=0, end=None)
            finally:
                converter.close()
            outputs.append(destination)
            continue

        profile = output_dir / f"lo-profile-{index}"
        profile.mkdir()
        command = [
            "libreoffice",
            "--headless",
            f"-env:UserInstallation=file://{profile.as_posix()}",
            "--convert-to",
            "pdf:writer_pdf_Export",
            "--outdir",
            str(output_dir),
            str(source),
        ]
        try:
            completed = subprocess.run(
                command, capture_output=True, text=True, timeout=600, check=False
            )
        except subprocess.TimeoutExpired as exc:
            raise JobFailure(ErrorCode.TIMEOUT, "Document conversion timed out") from exc
        finally:
            shutil.rmtree(profile, ignore_errors=True)
        generated = output_dir / f"{source.stem}.pdf"
        if completed.returncode != 0 or not generated.exists():
            raise JobFailure(ErrorCode.INVALID_FILE, "LibreOffice could not convert the document")
        destination = output_dir / f"{stem}_{index}.pdf"
        generated.replace(destination)
        outputs.append(destination)
    return package_outputs(output_dir, outputs, "converted-documents.zip")


def merge_pdfs(files: list[dict[str, Any]], output_dir: Path) -> Path:
    if len(files) < 2:
        raise JobFailure(ErrorCode.INVALID_FILE, "At least two PDF files are required")
    destination = output_dir / "merged.pdf"
    merged = pikepdf.Pdf.new()
    for item in files:
        with pikepdf.open(item["path"]) as document:
            merged.pages.extend(document.pages)
    merged.save(destination)
    merged.close()
    return destination


def parse_ranges(value: str, page_count: int) -> list[tuple[int, int]]:
    ranges: list[tuple[int, int]] = []
    for raw_part in value.split(","):
        part = raw_part.strip()
        if not part:
            continue
        match = re.fullmatch(r"(\d+)(?:-(\d+))?", part)
        if not match:
            raise JobFailure(ErrorCode.INVALID_FILE, "Invalid page range")
        start = int(match.group(1))
        end = int(match.group(2) or start)
        if start < 1 or end < start or end > page_count:
            raise JobFailure(ErrorCode.INVALID_FILE, "Page range is outside the document")
        ranges.append((start - 1, end - 1))
    if not ranges:
        raise JobFailure(ErrorCode.INVALID_FILE, "At least one page range is required")
    return ranges


def pdf_batch_prefix(files: list[dict[str, Any]], index: int) -> str:
    if len(files) == 1:
        return ""
    return f"{index:02d}-{clean_stem(files[index - 1]['original'])[:48]}-"


def split_pdf(files: list[dict[str, Any]], output_dir: Path, options: dict[str, Any]) -> Path:
    if not files:
        raise JobFailure(ErrorCode.INVALID_FILE, "Select at least one PDF")
    outputs: list[Path] = []
    total_bytes = 0
    total_pages = 0
    with ExitStack() as stack:
        plans = []
        for index, item in enumerate(files, 1):
            source = stack.enter_context(pikepdf.open(item["path"]))
            count = len(source.pages)
            if not count:
                raise JobFailure(ErrorCode.INVALID_FILE, "The PDF has no pages")
            if options.get("mode") == "each":
                ranges = [(page, page) for page in range(count)]
            else:
                try:
                    ranges = parse_ranges(str(options.get("ranges", "")), count)
                except JobFailure as exc:
                    raise JobFailure(
                        exc.code,
                        f"PDF #{index} ({count} pages): {exc.message}",
                        details={"pdfIndex": index, "pageCount": count},
                    ) from exc
            total_pages += sum(end - start + 1 for start, end in ranges)
            if total_pages > settings.max_pdf_pages:
                raise JobFailure(ErrorCode.PDF_TOO_MANY_PAGES, "Too many selected PDF pages")
            plans.append((source, ranges, pdf_batch_prefix(files, index)))

        for source, ranges, prefix in plans:
            for number, (start, end) in enumerate(ranges, 1):
                name = f"{prefix}pages-{start + 1}-{end + 1}_{number}.pdf"
                destination = output_dir / name
                with pikepdf.Pdf.new() as result:
                    result.pages.extend(source.pages[start : end + 1])
                    result.save(destination)
                total_bytes += destination.stat().st_size
                if total_bytes > settings.max_result_bytes:
                    raise JobFailure(ErrorCode.RESULT_TOO_LARGE, "Split PDFs are too large")
                outputs.append(destination)
    return package_outputs(output_dir, outputs, "split-pdf.zip")


def images_to_pdf(files: list[dict[str, Any]], output_dir: Path, options: dict[str, Any]) -> Path:
    page_mode = str(options.get("pageSize", "a4"))
    margin_mm = max(0, min(30, int(options.get("margin", 10))))
    orientation = str(options.get("orientation", "auto"))
    dpi = 150
    pages: list[Image.Image] = []
    for item in files:
        with Image.open(item["path"]) as source:
            image = ImageOps.exif_transpose(source).convert("RGB")
            image.load()
        if page_mode == "original":
            pages.append(image)
            continue
        landscape = orientation == "landscape" or (
            orientation == "auto" and image.width > image.height
        )
        page_size = (1754, 1240) if landscape else (1240, 1754)
        margin_px = round(margin_mm / 25.4 * dpi)
        canvas = Image.new("RGB", page_size, "white")
        fitted = ImageOps.contain(
            image,
            (page_size[0] - 2 * margin_px, page_size[1] - 2 * margin_px),
            Image.Resampling.LANCZOS,
        )
        canvas.paste(
            fitted, ((page_size[0] - fitted.width) // 2, (page_size[1] - fitted.height) // 2)
        )
        pages.append(canvas)
    if not pages:
        raise JobFailure(ErrorCode.INVALID_FILE, "At least one image is required")
    destination = output_dir / "images.pdf"
    pages[0].save(destination, "PDF", save_all=True, append_images=pages[1:], resolution=dpi)
    return destination


def pdf_to_images(files: list[dict[str, Any]], output_dir: Path, options: dict[str, Any]) -> Path:
    if not files:
        raise JobFailure(ErrorCode.INVALID_FILE, "Select at least one PDF")
    fmt = str(options.get("format", "png")).lower()
    if fmt not in {"jpg", "jpeg", "png", "webp"}:
        raise JobFailure(ErrorCode.UNSUPPORTED_FORMAT, "Unsupported output image format")
    dpi = int(options.get("dpi", 150))
    if dpi not in {150, 300}:
        raise JobFailure(ErrorCode.INVALID_FILE, "DPI must be 150 or 300")
    scale = dpi / 72
    quality = int(options.get("quality", 100))
    outputs: list[Path] = []
    total_bytes = 0
    with ExitStack() as stack:
        documents = [
            stack.enter_context(closing(pdfium.PdfDocument(item["path"]))) for item in files
        ]
        if any(len(doc) == 0 for doc in documents):
            raise JobFailure(ErrorCode.INVALID_FILE, "The PDF has no pages")
        if sum(map(len, documents)) > settings.max_pdf_pages:
            raise JobFailure(ErrorCode.PDF_TOO_MANY_PAGES, "Too many PDF pages in one job")

        for index, document in enumerate(documents, 1):
            prefix = pdf_batch_prefix(files, index)
            for number in range(1, len(document) + 1):
                name = f"{prefix}page-{number:03d}{image_extension(fmt)}"
                destination = output_dir / name
                with closing(document[number - 1]) as page:
                    width, height = page.get_size()
                    pixels = math.ceil(width * scale) * math.ceil(height * scale)
                    if pixels > settings.max_image_pixels:
                        raise JobFailure(ErrorCode.IMAGE_TOO_LARGE, "PDF page is too large")
                    with closing(page.render(scale=scale)) as bitmap, bitmap.to_pil() as image:
                        save_image(image, destination, fmt, quality)
                total_bytes += destination.stat().st_size
                if total_bytes > settings.max_result_bytes:
                    raise JobFailure(ErrorCode.RESULT_TOO_LARGE, "PDF images are too large")
                outputs.append(destination)
    return package_outputs(output_dir, outputs, "pdf-pages.zip")


async def execute(
    operation: Operation, files: list[dict[str, Any]], output_dir: Path, options: dict[str, Any]
) -> OperationResult:
    warnings: list[JobWarning] = []
    if operation in {Operation.UPSCALE, Operation.UPSCALE_PREVIEW}:
        result = await upscale(files, output_dir, options, warnings=warnings)
    elif operation is Operation.IMAGE_ENHANCE:
        result = await upscale(
            files, output_dir, {**options, "scale": 1, "model": "clean"}, warnings=warnings
        )
    elif operation is Operation.IMAGE_PIPELINE:
        from .image_pipeline import image_pipeline

        result = await image_pipeline(files, output_dir, options, warnings=warnings)
    elif operation is Operation.OCR:
        from .ocr import run_ocr_isolated

        return await run_ocr_isolated(files, output_dir, options)
    elif operation is Operation.REMOVE_BACKGROUND:
        result = await remove_background(files, output_dir, options)
    elif operation is Operation.IMAGE_CONVERT:
        result = await asyncio.to_thread(convert_images, files, output_dir, options)
    elif operation is Operation.DOCUMENT_CONVERT:
        result = await asyncio.to_thread(convert_documents, files, output_dir, options)
    elif operation is Operation.PDF_MERGE:
        result = await asyncio.to_thread(merge_pdfs, files, output_dir)
    elif operation is Operation.PDF_SPLIT:
        result = await asyncio.to_thread(split_pdf, files, output_dir, options)
    elif operation is Operation.IMAGES_TO_PDF:
        result = await asyncio.to_thread(images_to_pdf, files, output_dir, options)
    elif operation is Operation.PDF_TO_IMAGES:
        result = await asyncio.to_thread(pdf_to_images, files, output_dir, options)
    elif operation is Operation.WORD_TO_EXCEL:
        office_result = await run_office_isolated(operation, files, output_dir, options)
        ensure_result_limit(office_result.path)
        return office_result
    elif operation is Operation.EXCEL_TO_WORD:
        office_result = await run_office_isolated(operation, files, output_dir, options)
        ensure_result_limit(office_result.path)
        return office_result
    else:
        raise JobFailure(ErrorCode.UNSUPPORTED_FORMAT, "Unknown operation")
    ensure_result_limit(result)
    return OperationResult(result, warnings)


def result_mime(path: Path) -> str:
    return MIME_BY_SUFFIX.get(path.suffix.lower(), "application/octet-stream")
