import base64
import zipfile
from io import BytesIO

import httpx
import pytest
from PIL import Image, ImageOps

from app.image_batch import first_copies
from app.image_pipeline import image_pipeline
from app.operations import remove_background, upscale


def item(path):
    return {"path": str(path), "original": path.name}


def mock_images(monkeypatch, size):
    calls = []
    output = BytesIO()
    Image.new("RGBA", size, (0, 100, 8, 193)).save(output, "PNG")

    def respond(request):
        calls.append(request)
        if request.url.path.endswith("/process"):
            data = base64.b64encode(output.getvalue()).decode()
            return httpx.Response(200, json={"result_image": data})
        return httpx.Response(
            200, content=output.getvalue(),
            headers={"content-type": "image/png", "x-faces-restored": "0"},
        )

    client = httpx.AsyncClient
    monkeypatch.setattr(
        "app.operations.httpx.AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(respond), **kw),
    )
    return calls


def test_reuse_requires_equal_contents_and_only_lasts_one_call(tmp_path):
    inputs = []
    for i, data in enumerate([b"abc", b"xyz", b"abc", b"x"]):
        source = tmp_path / str(i)
        source.write_bytes(data)
        inputs.append(item(source))
    assert first_copies(inputs) == [None, None, 0, None]
    assert first_copies(inputs[2:]) == [None, None]


@pytest.mark.parametrize("operation", [upscale, remove_background, image_pipeline])
async def test_batch_runs_once_but_keeps_all_names_and_warnings(tmp_path, monkeypatch, operation):
    inputs = []
    for name in ("alpha.png", "copy.png"):
        path = tmp_path / name
        Image.new("RGBA", (30, 40), "blue").save(path)
        inputs.append(item(path))
    calls = mock_images(monkeypatch, (60, 80))
    warnings = []
    options = {"format": "webp", "removeBackground": False, "scale": 2, "faceRestoration": 100}
    kwargs = {} if operation is remove_background else {"warnings": warnings}
    result = await operation(inputs, tmp_path, options, **kwargs)
    assert len(calls) == 1
    with zipfile.ZipFile(result) as z:
        names = z.namelist()
        assert len(names) == 2 and names[0] != names[1]
        assert z.read(names[0]) == z.read(names[1])
        assert all(name.endswith(".webp") for name in names)
    if operation is not remove_background:
        assert [w.details["file"] for w in warnings] == ["alpha.png", "copy.png"]


@pytest.mark.parametrize("fmt", ["JPEG", "TIFF", "PNG"])
async def test_sizing_uses_oriented_dimensions(tmp_path, monkeypatch, fmt):
    source = tmp_path / "input.img"
    exif = Image.Exif()
    exif[274] = 6
    Image.new("RGB", (37, 19), "red").save(source, fmt, exif=exif)
    with Image.open(source) as image:
        expected = tuple(v * 2 for v in ImageOps.exif_transpose(image).size)
    mock_images(monkeypatch, expected)
    output = await upscale([item(source)], tmp_path, {"format": "png", "scale": 2})
    with Image.open(output) as image:
        assert image.size == expected


async def test_zero_clean_keeps_alpha_and_orientation_without_inference(tmp_path, monkeypatch):
    path = tmp_path / "alpha.png"
    exif = Image.Exif()
    exif[274] = 6
    Image.new("RGBA", (13, 27), (4, 56, 198, 127)).save(path, exif=exif)
    calls = mock_images(monkeypatch, (27, 13))
    options = {"scale": 1, "strength": 0, "format": "png", "model": "clean"}
    out = await upscale([item(path)], tmp_path, options)
    assert not calls
    with Image.open(out) as result, Image.open(path) as original:
        assert result.size == (27, 13)
        assert result.tobytes() == ImageOps.exif_transpose(original).convert("RGBA").tobytes()
    await upscale([item(path)], tmp_path, {**options, "faceRestoration": 50})
    assert len(calls) == 1
