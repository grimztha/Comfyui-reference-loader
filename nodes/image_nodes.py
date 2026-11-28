"""Image processing nodes: interactive LoadImageCrop and Megapixel Downscaling."""

import math
import os

import folder_paths  # type: ignore[import-not-found]
import node_helpers  # type: ignore[import-not-found]
import numpy as np
import torch
from PIL import Image, ImageOps, ImageSequence

from .common import (
    ASPECT_RATIOS,
    DIVISIBLE_BY,
    MAX_IMAGE_FRAMES,
    MAX_IMAGE_PIXELS_TOTAL,
    _parse_crop,
    compute_scaled_dims,
    exists_safe_filepath,
    hash_file_and_params,
    list_media_files,
    logger,
    normalize_media_arg,
    parse_aspect_ratio,
    resolve_safe_filepath,
)

IMAGE_EXTS = (
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".bmp",
    ".tiff",
    ".tif",
    ".gif",
    ".tga",
    ".avif",
)


class LoadImageCrop:
    CATEGORY = "reference_loader/image"
    FUNCTION = "load"
    RETURN_TYPES = ("IMAGE", "MASK", "INT", "INT")
    RETURN_NAMES = ("image", "mask", "width", "height")
    DESCRIPTION = (
        "Loads an image with interactive visual crop editing on the node preview. "
        "Supports aspect ratio locking, megapixel downscaling, and dimension alignment."
    )

    OUTPUT_TOOLTIPS = (
        "The loaded image, cropped to selection and scaled if options are set.",
        "Alpha channel mask, cropped and scaled to match the image.",
        "Output image width in pixels.",
        "Output image height in pixels.",
    )

    _normalize_image_arg = staticmethod(normalize_media_arg)

    @classmethod
    def _list_image_files(cls, input_dir):
        """List image files in input directory."""
        return list_media_files(input_dir, ["image"], IMAGE_EXTS)

    @classmethod
    def INPUT_TYPES(cls):
        try:
            input_dir = folder_paths.get_input_directory()
            os.makedirs(input_dir, exist_ok=True)
            files = sorted(cls._list_image_files(input_dir))
        except (OSError, RuntimeError, ValueError, TypeError) as exc:
            logger.warning("LoadImageCrop.INPUT_TYPES failed to list input files: %s", exc)
            files = []
        return {
            "required": {
                "image": (
                    files,
                    {
                        "image_upload": True,
                        "tooltip": "The image file to load. Upload, drag & drop, or pick an existing input file.",
                    },
                ),
                "crop": (
                    "STRING",
                    {
                        "default": "",
                        "tooltip": "Managed by the crop editor on the node — no need to edit by hand.",
                    },
                ),
                "aspect_ratio": (
                    ASPECT_RATIOS,
                    {
                        "default": "None",
                        "tooltip": (
                            "Lock crop selection to a fixed aspect ratio "
                            "(e.g. 16:9, 9:16, 1:1), or 'None' for freeform."
                        ),
                    },
                ),
                "max_megapixels": (
                    "FLOAT",
                    {
                        "default": 0.0,
                        "min": 0.0,
                        "max": 128.0,
                        "step": 0.01,
                        "tooltip": (
                            "Downscale the selected image area if it exceeds this megapixel "
                            "budget. Set to 0 to disable downscaling."
                        ),
                    },
                ),
                "divisible_by": (
                    DIVISIBLE_BY,
                    {
                        "default": "disabled",
                        "tooltip": (
                            "Snap output dimensions to multiples of 8, 16, 32, or 64 "
                            "for VAE and model compatibility."
                        ),
                    },
                ),
            }
        }

    def load(
        self,
        image,
        crop="",
        aspect_ratio="None",
        max_megapixels=0.0,
        divisible_by="disabled",
        **kwargs,
    ):
        image_path = resolve_safe_filepath(image, node_name="LoadImageCrop")

        output_images = []
        output_masks = []
        w, h = None, None
        total_pixels = 0

        with node_helpers.pillow(Image.open, image_path) as img:
            # Guard dimensions before decoding pixels.
            pre_w, pre_h = img.size
            if pre_w * pre_h > MAX_IMAGE_PIXELS_TOTAL:
                raise ValueError(
                    f"Image too large ({pre_w}x{pre_h}). Maximum supported size is 500 megapixels."
                )

            for i in ImageSequence.Iterator(img):
                if len(output_images) >= MAX_IMAGE_FRAMES:
                    raise ValueError(
                        f"Image sequence too long (>{MAX_IMAGE_FRAMES} frames)."
                    )

                i = node_helpers.pillow(ImageOps.exif_transpose, i)
                fw, fh = i.size
                if len(output_images) == 0:
                    w, h = fw, fh
                if (fw, fh) != (w, h):
                    continue

                total_pixels += w * h
                if total_pixels > MAX_IMAGE_PIXELS_TOTAL:
                    frame_num = len(output_images) + 1
                    raise ValueError(
                        f"Cumulative image pixels exceed 500 megapixels ({w}x{h} across {frame_num} frames)."
                    )

                frame = i.convert("RGB")
                frame_arr = np.array(frame).astype(np.float32) / 255.0
                frame_t = torch.from_numpy(frame_arr)[None,]
                if "A" in i.getbands():
                    mask = np.array(i.getchannel("A")).astype(np.float32) / 255.0
                    mask = 1.0 - torch.from_numpy(mask)
                elif i.mode == "P" and "transparency" in i.info:
                    rgba = i.convert("RGBA")
                    mask = np.array(rgba.getchannel("A")).astype(np.float32) / 255.0
                    mask = 1.0 - torch.from_numpy(mask)
                else:
                    mask = torch.zeros((h, w), dtype=torch.float32)
                output_images.append(frame_t)
                output_masks.append(mask.unsqueeze(0))

        if not output_images:
            raise ValueError(f"No valid image frames found in: {image_path}")

        images = torch.cat(output_images, dim=0)
        masks = torch.cat(output_masks, dim=0)

        box = _parse_crop(crop, images.shape[2], images.shape[1])
        if box is not None:
            x0, y0, x1, y1 = box
            images = images[:, y0:y1, x0:x1, :]
            masks = masks[:, y0:y1, x0:x1]

        # Enforce aspect_ratio on the backend if set (center-crop when ratio differs).
        ar_tuple = parse_aspect_ratio(aspect_ratio)
        if ar_tuple is not None:
            height, width = images.shape[1], images.shape[2]
            target_aspect = ar_tuple[0] / ar_tuple[1]
            current_aspect = width / max(1, height)
            if abs(current_aspect - target_aspect) > 0.005:
                if current_aspect > target_aspect:
                    crop_w = max(1, min(width, round(height * target_aspect)))
                    cx = max(0, (width - crop_w) // 2)
                    images = images[:, :, cx : cx + crop_w, :]
                    masks = masks[:, :, cx : cx + crop_w]
                else:
                    crop_h = max(1, min(height, round(width / target_aspect)))
                    cy = max(0, (height - crop_h) // 2)
                    images = images[:, cy : cy + crop_h, :, :]
                    masks = masks[:, cy : cy + crop_h, :]

        height, width = images.shape[1], images.shape[2]
        new_width, new_height = compute_scaled_dims(
            width,
            height,
            max_megapixels=max_megapixels,
            divisible_by=divisible_by,
            min_div=1,
        )

        if new_width != width or new_height != height:
            import comfy.utils  # type: ignore[import-not-found]

            images = comfy.utils.common_upscale(
                images.movedim(-1, 1), new_width, new_height, "lanczos", "disabled"
            ).movedim(1, -1)
            masks = comfy.utils.common_upscale(
                masks.unsqueeze(1), new_width, new_height, "bilinear", "disabled"
            ).squeeze(1)

        images = images.clamp(0.0, 1.0)
        masks = masks.clamp(0.0, 1.0)

        out_w = int(images.shape[2])
        out_h = int(images.shape[1])
        return (images, masks, out_w, out_h)

    @classmethod
    def IS_CHANGED(
        cls,
        image,
        crop="",
        aspect_ratio="None",
        max_megapixels=0.0,
        divisible_by="disabled",
        **kwargs,
    ):
        try:
            image_path = resolve_safe_filepath(image, node_name="LoadImageCrop")
            if not os.path.isfile(image_path):
                return ""
            return hash_file_and_params(
                image_path, crop, aspect_ratio, max_megapixels, divisible_by
            )
        except (OSError, ValueError, TypeError):
            return f"{image}:{crop}:{aspect_ratio}:{max_megapixels}:{divisible_by}"

    @classmethod
    def VALIDATE_INPUTS(
        cls,
        image,
        crop="",
        aspect_ratio="None",
        max_megapixels=0.0,
        divisible_by="disabled",
        **kwargs,
    ):
        normalized = cls._normalize_image_arg(image)
        if not normalized:
            return "No image file selected"
        if not isinstance(normalized, str) or not exists_safe_filepath(normalized):
            return f"Invalid image file: {normalized}"
        return True


class DownscaleImageToMegapixels:
    CATEGORY = "reference_loader/image"
    FUNCTION = "downscale"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("image",)
    DESCRIPTION = (
        "Scales an image down to fit within a target megapixel budget while preserving aspect ratio. "
        "Images already under the target pass through untouched."
    )

    OUTPUT_TOOLTIPS = (
        "The image scaled down to the target megapixel budget (or None if unconnected).",
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "megapixels": (
                    "FLOAT",
                    {
                        "default": 1.0,
                        "min": 0.01,
                        "max": 128.0,
                        "step": 0.01,
                        "tooltip": (
                            "Maximum output size in megapixels (1.0 = 1024x1024 pixels). "
                            "Larger images are scaled down; smaller ones pass through untouched."
                        ),
                    },
                ),
                "method": (
                    ["lanczos", "area", "bicubic", "bilinear", "nearest-exact"],
                    {
                        "default": "lanczos",
                        "tooltip": "Resampling filter used when downscaling.",
                    },
                ),
            },
            "optional": {
                "image": (
                    "IMAGE",
                    {
                        "tooltip": "The image to downscale. Leave unconnected to output None (bypass).",
                    },
                ),
            },
        }

    def downscale(self, megapixels, method, image=None):
        if image is None:
            return (None,)
        if not isinstance(image, torch.Tensor):
            return (image,)
        if image.dim() == 3:
            image = image.unsqueeze(0)
        elif image.dim() != 4 or image.shape[0] == 0:
            return (image,)

        try:
            mp = float(megapixels)
            if not math.isfinite(mp) or mp <= 0:
                return (image,)
        except (TypeError, ValueError):
            return (image,)

        import comfy.utils  # type: ignore[import-not-found]

        height, width = image.shape[1], image.shape[2]
        if width <= 0 or height <= 0:
            return (image,)
        new_width, new_height = compute_scaled_dims(width, height, max_megapixels=mp)
        if new_width == width and new_height == height:
            return (image,)
        samples = image.movedim(-1, 1)
        samples = comfy.utils.common_upscale(
            samples, new_width, new_height, method, "disabled"
        )
        return (samples.movedim(1, -1).clamp(0.0, 1.0),)
