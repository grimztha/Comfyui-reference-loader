"""Portable ComfyUI test environment bootstrapper.

Allows backend tests to run cleanly with or without a full ComfyUI installation
by providing isolated temporary input/output/temp directories and lightweight
fallback shims for `folder_paths`, `node_helpers`, and `comfy.utils`.
"""

import mimetypes
import os
import sys
import tempfile
import types

import torch

_TEMP_ROOT = None


def ensure_comfy_test_env():
    """Ensure repo root is on sys.path and ComfyUI modules point to isolated temp dirs."""
    global _TEMP_ROOT

    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    if repo_root not in sys.path:
        sys.path.insert(0, repo_root)

    comfy_dir = os.environ.get("COMFYUI_DIR")
    if comfy_dir and os.path.isdir(comfy_dir) and comfy_dir not in sys.path:
        sys.path.insert(0, comfy_dir)

    if _TEMP_ROOT is None:
        _TEMP_ROOT = tempfile.TemporaryDirectory(prefix="comfyui_ref_loader_tests_")
        for sub in ("input", "output", "temp"):
            os.makedirs(os.path.join(_TEMP_ROOT.name, sub), exist_ok=True)

    input_dir = os.path.join(_TEMP_ROOT.name, "input")
    output_dir = os.path.join(_TEMP_ROOT.name, "output")
    temp_dir = os.path.join(_TEMP_ROOT.name, "temp")

    if "folder_paths" not in sys.modules:
        try:
            import folder_paths  # type: ignore[import-not-found]
        except ImportError:
            folder_paths = _create_mock_folder_paths(input_dir, output_dir, temp_dir)
            sys.modules["folder_paths"] = folder_paths

    import folder_paths  # type: ignore[import-not-found]

    # Always redirect ComfyUI directories to isolated temporary folders so tests
    # never pollute a developer's live ComfyUI input/output/temp directories.
    if hasattr(folder_paths, "set_input_directory"):
        folder_paths.set_input_directory(input_dir)
    else:
        folder_paths.input_directory = input_dir
    if hasattr(folder_paths, "set_output_directory"):
        folder_paths.set_output_directory(output_dir)
    else:
        folder_paths.output_directory = output_dir
    if hasattr(folder_paths, "set_temp_directory"):
        folder_paths.set_temp_directory(temp_dir)
    else:
        folder_paths.temp_directory = temp_dir

    if "node_helpers" not in sys.modules:
        try:
            import node_helpers  # type: ignore[import-not-found]  # noqa: F401
        except ImportError:
            nh = types.ModuleType("node_helpers")
            nh.pillow = lambda fn, arg: fn(arg)
            sys.modules["node_helpers"] = nh

    if "comfy.utils" not in sys.modules:
        try:
            import comfy.utils  # type: ignore[import-not-found]  # noqa: F401
        except ImportError:
            comfy_pkg = sys.modules.setdefault("comfy", types.ModuleType("comfy"))
            comfy_utils = types.ModuleType("comfy.utils")
            comfy_utils.common_upscale = _mock_common_upscale
            comfy_pkg.utils = comfy_utils
            sys.modules["comfy.utils"] = comfy_utils

    return _TEMP_ROOT.name, input_dir, output_dir, temp_dir


def _mock_common_upscale(samples, width, height, upscale_method, crop):
    mode = "bilinear"
    kwargs = {"align_corners": False}
    if upscale_method in ("nearest", "nearest-exact"):
        mode = "nearest-exact"
        kwargs = {}
    elif upscale_method == "area":
        mode = "area"
        kwargs = {}
    elif upscale_method == "bicubic":
        mode = "bicubic"
    return torch.nn.functional.interpolate(
        samples, size=(int(height), int(width)), mode=mode, **kwargs
    )


def _create_mock_folder_paths(input_dir, output_dir, temp_dir):
    fp = types.ModuleType("folder_paths")
    fp.input_directory = input_dir
    fp.output_directory = output_dir
    fp.temp_directory = temp_dir

    fp.set_input_directory = lambda d: setattr(fp, "input_directory", d)
    fp.set_output_directory = lambda d: setattr(fp, "output_directory", d)
    fp.set_temp_directory = lambda d: setattr(fp, "temp_directory", d)
    fp.get_input_directory = lambda: fp.input_directory
    fp.get_output_directory = lambda: fp.output_directory
    fp.get_temp_directory = lambda: fp.temp_directory

    def get_directory_by_type(type_name):
        if type_name == "input":
            return fp.input_directory
        if type_name == "output":
            return fp.output_directory
        if type_name == "temp":
            return fp.temp_directory
        return None

    def annotated_filepath(name):
        if name.endswith("[output]"):
            return name[:-9], fp.output_directory
        if name.endswith("[input]"):
            return name[:-8], fp.input_directory
        if name.endswith("[temp]"):
            return name[:-7], fp.temp_directory
        return name, None

    def get_annotated_filepath(name, default_dir=None):
        stripped, base = annotated_filepath(name)
        if base is None:
            base = default_dir if default_dir is not None else fp.input_directory
        return os.path.abspath(os.path.join(base, stripped))

    def exists_annotated_filepath(name):
        return os.path.exists(get_annotated_filepath(name))

    def filter_files_content_types(files, content_types):
        out = []
        for f in files:
            mime, _ = mimetypes.guess_type(f, strict=False)
            if mime and mime.split("/")[0] in content_types:
                out.append(f)
        return out

    fp.get_directory_by_type = get_directory_by_type
    fp.annotated_filepath = annotated_filepath
    fp.get_annotated_filepath = get_annotated_filepath
    fp.exists_annotated_filepath = exists_annotated_filepath
    fp.filter_files_content_types = filter_files_content_types
    return fp
