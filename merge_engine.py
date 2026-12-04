import sys
import json
import os
import re
import tempfile
import io
import uuid
import math
import shutil
import time
import traceback
import zipfile

from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, ByteStringObject

try:
    import fitz
    from PIL import Image
    has_fitz = True
except ImportError:
    has_fitz = False


# Standard sheet sizes in PDF points (portrait: width, height)
PAGE_SIZES = {
    'a4': (595.28, 841.89),
    'letter': (612.0, 792.0),
}

COMPRESSION_PRESETS = {
    'none': {'optimize': False, 'triggerDpi': 300, 'targetDpi': 150, 'jpegQuality': 85},
    'print': {'optimize': True, 'triggerDpi': 350, 'targetDpi': 300, 'jpegQuality': 90},
    'balanced': {'optimize': True, 'triggerDpi': 200, 'targetDpi': 150, 'jpegQuality': 80},
    'web': {'optimize': True, 'triggerDpi': 120, 'targetDpi': 96, 'jpegQuality': 68},
}


def _sanitize_filename(name, default='document'):
    if not name:
        return default
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', str(name)).strip(' .')
    return cleaned if cleaned else default


def _unique_filepath(directory, base_name, ext, used_names):
    clean_base = _sanitize_filename(base_name)
    candidate = f"{clean_base}{ext}"
    counter = 2
    while candidate.lower() in used_names:
        candidate = f"{clean_base}_{counter}{ext}"
        counter += 1
    used_names.add(candidate.lower())
    return os.path.join(directory, candidate)


def _safe_replace_file(temp_path, dest_path, report):
    for _ in range(10):
        try:
            shutil.move(temp_path, dest_path)
            return True
        except Exception:
            time.sleep(0.5)
    report["errors"].append(f"Failed to overwrite output file due to file lock: {os.path.basename(dest_path)}")
    try:
        if os.path.exists(temp_path):
            os.remove(temp_path)
    except Exception:
        pass
    return False


def _get_visual_page_dims(page, extra_rot=0):
    try:
        current_rot = int(getattr(page, 'rotation', page.get('/Rotate', 0)) or 0)
    except Exception:
        current_rot = 0
    total_rot = (current_rot + int(extra_rot or 0)) % 360
    is_swapped = (total_rot // 90) % 2 != 0
    pw = float(page.mediabox.width)
    ph = float(page.mediabox.height)
    return (ph, pw) if is_swapped else (pw, ph)


def _get_first_page_visual_dims(items_list):
    for item in items_list:
        file_path = item.get('path')
        page_index = int(item.get('originalIndex', 0))
        rot = int(item.get('rot', 0) or 0)
        if not file_path or not os.path.exists(file_path):
            continue
        try:
            reader = PdfReader(file_path, strict=False)
            if page_index < len(reader.pages):
                w, h = _get_visual_page_dims(reader.pages[page_index], rot)
                if w > 0 and h > 0:
                    return (w, h)
        except Exception:
            continue
    return None


def _resolve_compression(export_options):
    preset = (export_options.get('compressionPreset') or '').lower()
    if preset in COMPRESSION_PRESETS:
        cfg = COMPRESSION_PRESETS[preset]
        return cfg['optimize'], cfg['triggerDpi'], cfg['targetDpi'], cfg['jpegQuality']

    if preset == 'custom':
        optimize = True
    else:
        optimize = bool(export_options.get('optimize', False))

    try:
        trigger_dpi = max(36, min(1200, int(export_options.get('triggerDpi', 300))))
    except (ValueError, TypeError):
        trigger_dpi = 300
    try:
        target_dpi = max(36, min(1200, int(export_options.get('targetDpi', 150))))
    except (ValueError, TypeError):
        target_dpi = 150
    try:
        jpeg_quality = max(10, min(100, int(export_options.get('jpegQuality', 85))))
    except (ValueError, TypeError):
        jpeg_quality = 85

    return optimize, trigger_dpi, target_dpi, jpeg_quality


def _resolve_page_sizing(export_options, resize_to_fit, items_list):
    page_size = (export_options.get('pageSize') or '').lower()
    fit_mode = (export_options.get('fitMode') or 'width').lower()
    if fit_mode not in ('width', 'sheet'):
        fit_mode = 'width'

    if not page_size:
        page_size = 'a4' if resize_to_fit else 'original'

    if page_size == 'original':
        return None, fit_mode, 'original'
    if page_size in PAGE_SIZES:
        return PAGE_SIZES[page_size], fit_mode, page_size
    if page_size == 'match_first':
        dims = _get_first_page_visual_dims(items_list)
        return dims, fit_mode, 'match_first'
    return None, fit_mode, 'original'


def optimize_pdf_fitz(src_path, page_idx, target_dpi, trigger_dpi, jpeg_quality, group_report, stats):
    """Downsamples/compresses images above trigger_dpi using PyMuPDF+Pillow and returns temp PDF path."""
    doc = fitz.open(src_path)
    new_doc = fitz.open()
    new_doc.insert_pdf(doc, from_page=page_idx, to_page=page_idx)
    page = new_doc[0]

    seen_xrefs = set()

    for img_info in page.get_images(full=True):
        xref = img_info[0]
        smask = img_info[1]

        if xref in seen_xrefs:
            continue
        seen_xrefs.add(xref)

        # Skip transparent images to preserve alpha masks and avoid obscuring underlying vector data.
        if smask > 0:
            continue

        pix = fitz.Pixmap(new_doc, xref)
        if pix.alpha:
            continue

        if pix.n - pix.alpha > 3:
            pix = fitz.Pixmap(fitz.csRGB, pix)

        rects = page.get_image_rects(xref)
        if not rects:
            continue
        rect = rects[0]
        if rect.width <= 0 or rect.height <= 0:
            continue

        visual_dpi_x = (pix.width / rect.width) * 72.0
        visual_dpi_y = (pix.height / rect.height) * 72.0
        visual_dpi = max(visual_dpi_x, visual_dpi_y)

        # Respect trigger_dpi: skip images at or below the trigger threshold
        if visual_dpi <= trigger_dpi:
            continue

        orig_bytes = 0
        try:
            extracted = new_doc.extract_image(xref)
            if extracted and extracted.get("image"):
                orig_bytes = len(extracted["image"])
        except Exception:
            orig_bytes = 0

        scale = target_dpi / visual_dpi
        img_data = pix.tobytes("png")
        img = Image.open(io.BytesIO(img_data))

        if img.mode in ("RGBA", "P", "LA"):
            img = img.convert("RGB")
        elif img.mode != "RGB":
            img = img.convert("RGB")

        downsampled = False
        if scale < 1.0:
            new_w = max(1, int(round(pix.width * scale)))
            new_h = max(1, int(round(pix.height * scale)))
            img = img.resize((new_w, new_h), Image.Resampling.LANCZOS)
            downsampled = True

        out = io.BytesIO()
        img.save(out, format="JPEG", quality=jpeg_quality, optimize=True)
        out_bytes = out.getvalue()

        # Avoid bloating an already smaller image unless we actually downscaled its resolution
        if not downsampled and orig_bytes > 0 and len(out_bytes) >= orig_bytes:
            continue

        page.replace_image(xref, stream=out_bytes)
        stats["imagesOptimized"] += 1
        if orig_bytes > len(out_bytes):
            stats["bytesSaved"] += (orig_bytes - len(out_bytes))

        if downsampled:
            group_report["fixes"].append(
                f"Downsampled image (xref {xref}) from {int(round(visual_dpi))} DPI to {target_dpi} DPI (Q{jpeg_quality})"
            )
        else:
            group_report["fixes"].append(
                f"Recompressed image (xref {xref}) at JPEG quality {jpeg_quality}"
            )

    fd, temp_path = tempfile.mkstemp(suffix=".pdf")
    os.close(fd)
    new_doc.save(temp_path, garbage=4, deflate=True)
    new_doc.close()
    doc.close()
    return temp_path


def _build_bookmarks_toc(valid_items, report):
    """Builds a PyMuPDF TOC list with level-1 bookmarks per top-level item/group and nested source bookmarks."""
    toc = []
    if not valid_items:
        return toc

    # Group consecutive output pages belonging to the same top-level item/group
    sections = []
    for out_idx, item in enumerate(valid_items):
        out_pno = out_idx + 1  # 1-based page number
        sec_key = item.get('parentId') or item.get('parentName') or f"item_{out_idx}"
        sec_name = item.get('parentName') or os.path.basename(item.get('path', '')) or f"Document {len(sections) + 1}"
        if not sections or sections[-1]['key'] != sec_key:
            sections.append({
                'key': sec_key,
                'name': sec_name,
                'first_pno': out_pno,
                'entries': []
            })
        sections[-1]['entries'].append((item, out_pno))

    src_toc_cache = {}
    for sec in sections:
        base_title = os.path.splitext(sec['name'])[0] or sec['name']
        toc.append([1, base_title, sec['first_pno']])
        prev_lvl = 1

        # Group entries by source path within this section to map source bookmarks cleanly
        per_src_pages = {}
        src_order = []
        for item, out_pno in sec['entries']:
            src_path = item.get('path')
            orig_idx = int(item.get('originalIndex', 0))
            if not src_path or item.get('isTemp'):
                continue
            if src_path not in per_src_pages:
                per_src_pages[src_path] = {}
                src_order.append(src_path)
            # Keep first occurrence of a source page within this section
            if orig_idx not in per_src_pages[src_path]:
                per_src_pages[src_path][orig_idx] = out_pno

        for src_path in src_order:
            if src_path not in src_toc_cache:
                try:
                    with fitz.open(src_path) as sdoc:
                        src_toc_cache[src_path] = sdoc.get_toc(simple=True) or []
                except Exception:
                    src_toc_cache[src_path] = []

            page_map = per_src_pages[src_path]
            for entry in src_toc_cache[src_path]:
                if len(entry) < 3:
                    continue
                src_lvl, btitle, src_pno = entry[0], entry[1], entry[2]
                if not btitle:
                    continue
                src_idx = int(src_pno) - 1
                if src_idx not in page_map:
                    continue
                mapped_pno = page_map[src_idx]
                desired_lvl = max(2, int(src_lvl) + 1)
                # Ensure strictly valid MuPDF TOC level progression (cannot jump > +1)
                safe_lvl = min(desired_lvl, prev_lvl + 1)
                toc.append([safe_lvl, str(btitle), mapped_pno])
                prev_lvl = safe_lvl

    return toc


def _apply_annotations_to_doc(doc, overlays, items_list, redact_blur, report, stats):
    """
    Parses raw vector coordinates from the frontend and injects them natively
    into an open PyMuPDF document as pristine vector shapes and text (Zero Rasterization).
    When redact_blur is True, permanently redacts underlying PDF content inside BLUR regions
    before placing the pixelated mosaic.
    """
    def hex_to_rgb(hex_str):
        if hex_str == 'transparent' or not hex_str:
            return None
        h = hex_str.lstrip('#')
        if len(h) == 3:
            h = h[0]*2 + h[1]*2 + h[2]*2
        if len(h) != 6:
            return (0, 0, 0)
        return tuple(int(h[i:i+2], 16)/255.0 for i in (0, 2, 4))

    def get_dashes(style, thickness):
        if style == 'dashed':
            return f"[{thickness * 3:g} {thickness * 3:g}] 0"
        if style == 'dotted':
            return f"[{thickness:g} {thickness * 2:g}] 0"
        return None

    changed = False
    actual_i = 0

    for item in items_list:
        if actual_i >= len(doc):
            break
        page_id = item.get('id')
        page = doc[actual_i]
        actual_i += 1

        if not page_id or not overlays or page_id not in overlays:
            continue

        overlay = overlays[page_id]
        nodes = overlay.get('nodes', [])
        if not nodes:
            continue

        saved_rot = getattr(page, 'rotation', 0) or 0
        if saved_rot != 0:
            page.set_rotation(0)

        try:
            orig_rot_w = overlay.get('pageWidth', 0)
            orig_rot_h = overlay.get('pageHeight', 0)
            curr_rot_w = page.rect.width
            curr_rot_h = page.rect.height

            scale = 1.0
            orig_max = max(orig_rot_w, orig_rot_h)
            if orig_max > 0:
                scale = max(curr_rot_w, curr_rot_h) / orig_max

            def get_pt(x, y):
                return x * scale, y * scale

            # Pass 1: Precompute pixelated mosaic images for all BLUR nodes before any redaction
            precomputed_blurs = {}
            blur_rects = []
            for idx, node in enumerate(nodes):
                if node.get('type') != 'BLUR':
                    continue
                x1, y1 = get_pt(node['x'], node['y'])
                x2, y2 = get_pt(node['endX'], node['endY'])
                rect = fitz.Rect(min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)) & page.rect
                if rect.width >= 2 and rect.height >= 2:
                    pix = page.get_pixmap(clip=rect, dpi=150, alpha=False)
                    img = Image.open(io.BytesIO(pix.tobytes("png")))
                    pixel_size = max(6, int(node.get('pixelSize', 12) * scale * (150.0 / 72.0)))
                    small_w = max(1, img.width // pixel_size)
                    small_h = max(1, img.height // pixel_size)
                    pixelated = img.resize((small_w, small_h), Image.Resampling.BILINEAR).resize(
                        (img.width, img.height), Image.Resampling.NEAREST
                    )
                    out = io.BytesIO()
                    pixelated.save(out, format="PNG")
                    precomputed_blurs[idx] = (rect, out.getvalue())
                    blur_rects.append(rect)

            # Pass 2: True PDF redaction of underlying text/image pixels inside BLUR rectangles
            if redact_blur and blur_rects:
                for brect in blur_rects:
                    page.add_redact_annot(brect, fill=False)
                try:
                    redact_img_mode = getattr(fitz, 'PDF_REDACT_IMAGE_PIXELS', 2)
                    redact_line_mode = getattr(fitz, 'PDF_REDACT_LINE_ART_NONE', 0)
                    page.apply_redactions(images=redact_img_mode, graphics=redact_line_mode)
                except TypeError:
                    page.apply_redactions(images=getattr(fitz, 'PDF_REDACT_IMAGE_PIXELS', 2))
                stats["redactedRegions"] += len(blur_rects)

            # Pass 3: Render all annotation nodes in original z-order
            for node_idx, node in enumerate(nodes):
                shape = page.new_shape()

                ntype = node.get('type')
                color = hex_to_rgb(node.get('color'))
                fill_color = hex_to_rgb(node.get('fillColor'))
                has_stroke = node.get('strokeStyle') != 'none' and node.get('thickness', 1) > 0 and color is not None
                thickness = node.get('thickness', 1) * scale
                stroke_opacity = node.get('strokeOpacity', node.get('opacity', 100)) / 100.0
                fill_opacity = node.get('fillOpacity', node.get('opacity', 100)) / 100.0
                dashes = get_dashes(node.get('strokeStyle', 'solid'), thickness)

                blend_mode = node.get('blendMode', 'source-over')
                if blend_mode == 'destination-out':
                    color = (1.0, 1.0, 1.0)
                    fill_color = (1.0, 1.0, 1.0)
                    has_stroke = True

                if ntype in ('PATH', 'POLYLINE') and node.get('points'):
                    is_closed = node.get('closed', False)
                    effective_fill = fill_color if is_closed else None
                    if has_stroke or effective_fill is not None:
                        pts = [get_pt(p['x'], p['y']) for p in node.get('points')]
                        fitz_pts = [fitz.Point(x, y) for x, y in pts]
                        if is_closed and len(fitz_pts) > 0:
                            fitz_pts.append(fitz_pts[0])

                        shape.draw_polyline(fitz_pts)
                        shape.finish(
                            color=color if has_stroke else None,
                            fill=effective_fill,
                            width=thickness,
                            stroke_opacity=stroke_opacity,
                            fill_opacity=fill_opacity,
                            dashes=dashes,
                            lineCap=1, lineJoin=1,
                            closePath=is_closed
                        )
                        shape.commit()

                elif ntype == 'SHAPE':
                    stype = node.get('shapeType')
                    x1, y1 = get_pt(node['x'], node['y'])
                    x2, y2 = get_pt(node['endX'], node['endY'])

                    if stype == 'LINE':
                        if has_stroke:
                            shape.draw_line(fitz.Point(x1, y1), fitz.Point(x2, y2))
                            shape.finish(
                                color=color,
                                fill=None,
                                width=thickness,
                                stroke_opacity=stroke_opacity,
                                fill_opacity=fill_opacity,
                                dashes=dashes,
                                lineCap=1, lineJoin=1,
                                closePath=False
                            )
                            shape.commit()
                    elif stype == 'RECTANGLE':
                        if has_stroke or fill_color is not None:
                            ux1, uy1 = node['x'], node['y']
                            ux2, uy2 = node['endX'], node['endY']
                            pts = [
                                get_pt(ux1, uy1),
                                get_pt(ux2, uy1),
                                get_pt(ux2, uy2),
                                get_pt(ux1, uy2)
                            ]
                            fitz_pts = [fitz.Point(p[0], p[1]) for p in pts]
                            if len(fitz_pts) > 0:
                                fitz_pts.append(fitz_pts[0])
                            shape.draw_polyline(fitz_pts)
                            shape.finish(
                                color=color if has_stroke else None,
                                fill=fill_color,
                                width=thickness,
                                stroke_opacity=stroke_opacity,
                                fill_opacity=fill_opacity,
                                dashes=dashes,
                                lineCap=1, lineJoin=1,
                                closePath=True
                            )
                            shape.commit()
                    elif stype == 'ELLIPSE':
                        if has_stroke or fill_color is not None:
                            ux1, uy1 = node['x'], node['y']
                            ux2, uy2 = node['endX'], node['endY']
                            pts = [
                                get_pt(ux1, uy1),
                                get_pt(ux2, uy1),
                                get_pt(ux2, uy2),
                                get_pt(ux1, uy2)
                            ]
                            quad = fitz.Quad(pts[0], pts[1], pts[3], pts[2])
                            shape.draw_oval(quad)
                            shape.finish(
                                color=color if has_stroke else None,
                                fill=fill_color,
                                width=thickness,
                                stroke_opacity=stroke_opacity,
                                fill_opacity=fill_opacity,
                                dashes=dashes,
                                lineCap=1, lineJoin=1,
                                closePath=True
                            )
                            shape.commit()
                    elif stype == 'ARROW':
                        if has_stroke:
                            shape.draw_line(fitz.Point(x1, y1), fitz.Point(x2, y2))
                            shape.finish(
                                color=color,
                                width=thickness,
                                stroke_opacity=stroke_opacity,
                                dashes=dashes,
                                lineCap=1, lineJoin=1,
                                closePath=False
                            )
                            shape.commit()

                            dx = x2 - x1
                            dy = y2 - y1
                            if math.hypot(dx, dy) > 0.5:
                                shape = page.new_shape()
                                angle = math.atan2(dy, dx)
                                headlen = 12 * scale
                                p3 = fitz.Point(x2 - headlen * math.cos(angle - math.pi / 6), y2 - headlen * math.sin(angle - math.pi / 6))
                                p4 = fitz.Point(x2 - headlen * math.cos(angle + math.pi / 6), y2 - headlen * math.sin(angle + math.pi / 6))
                                shape.draw_line(fitz.Point(x2, y2), p3)
                                shape.draw_line(fitz.Point(x2, y2), p4)
                                shape.finish(
                                    color=color,
                                    width=thickness,
                                    stroke_opacity=stroke_opacity,
                                    dashes=None,
                                    lineCap=1, lineJoin=1,
                                    closePath=False
                                )
                                shape.commit()

                elif ntype == 'TEXT':
                    txt = node.get('text', '')
                    font_size = node.get('fontSize', 16) * scale
                    node_rot = node.get('rotation', 0)

                    lines = txt.split('\n')
                    font = fitz.Font("helv")

                    max_width = 0
                    for line in lines:
                        l = font.text_length(line, fontsize=font_size)
                        if l > max_width:
                            max_width = l

                    text_h = font_size * len(lines)
                    ux, uy = node['x'], node['y']

                    tcolor = hex_to_rgb(node.get('textColor', node.get('color', '#000000')))
                    if tcolor is None:
                        tcolor = (0, 0, 0)

                    if node.get('leaderHead') and node.get('leaderElbow'):
                        hx = node['leaderHead']['x'] - ux
                        hy = node['leaderHead']['y'] - uy
                        ex = node['leaderElbow']['x'] - ux
                        ey = node['leaderElbow']['y'] - uy

                        if node_rot != 0:
                            rad = -node_rot * math.pi / 180.0
                            hx, hy = hx * math.cos(rad) - hy * math.sin(rad), hx * math.sin(rad) + hy * math.cos(rad)
                            ex, ey = ex * math.cos(rad) - ey * math.sin(rad), ex * math.sin(rad) + ey * math.cos(rad)

                        minX_local = -node.get('padding', 5) - 1
                        maxX_local = (max_width/scale) + node.get('padding', 5) + 1
                        minY_local = -node.get('padding', 5) - 1
                        maxY_local = (text_h/scale) + node.get('padding', 5) + 1

                        cx_local = (minX_local + maxX_local) / 2.0
                        cy_local = (minY_local + maxY_local) / 2.0

                        ix_local = cx_local
                        iy_local = cy_local

                        dx_local = cx_local - ex
                        dy_local = cy_local - ey

                        if dx_local != 0 or dy_local != 0:
                            tX = -float('inf')
                            tY = -float('inf')
                            if dx_local > 0:
                                tX = (minX_local - ex) / float(dx_local)
                            elif dx_local < 0:
                                tX = (maxX_local - ex) / float(dx_local)
                            if dy_local > 0:
                                tY = (minY_local - ey) / float(dy_local)
                            elif dy_local < 0:
                                tY = (maxY_local - ey) / float(dy_local)
                            t = max(0, min(1, max(tX, tY)))
                            ix_local = ex + t * dx_local
                            iy_local = ey + t * dy_local

                        if node_rot != 0:
                            rad_back = node_rot * math.pi / 180.0
                            ix_global = ux + (ix_local * math.cos(rad_back) - iy_local * math.sin(rad_back))
                            iy_global = uy + (ix_local * math.sin(rad_back) + iy_local * math.cos(rad_back))
                        else:
                            ix_global = ux + ix_local
                            iy_global = uy + iy_local

                        p1 = get_pt(ix_global, iy_global)
                        p2 = get_pt(node['leaderElbow']['x'], node['leaderElbow']['y'])
                        p3 = get_pt(node['leaderHead']['x'], node['leaderHead']['y'])

                        leader_color = color if color is not None else tcolor
                        leader_width = thickness if thickness > 0 else 2 * scale
                        leader_dashes = get_dashes(node.get('strokeStyle', 'solid'), leader_width)

                        shape.draw_polyline([fitz.Point(*p1), fitz.Point(*p2), fitz.Point(*p3)])
                        shape.finish(
                            color=leader_color,
                            width=leader_width,
                            stroke_opacity=stroke_opacity,
                            dashes=leader_dashes,
                            lineCap=1, lineJoin=1,
                            closePath=False
                        )
                        shape.commit()

                        if math.hypot(p3[0] - p2[0], p3[1] - p2[1]) > 0.5:
                            shape = page.new_shape()
                            angle = math.atan2(p3[1] - p2[1], p3[0] - p2[0])
                            headlen = 12 * scale
                            p4 = fitz.Point(p3[0] - headlen * math.cos(angle - math.pi / 6), p3[1] - headlen * math.sin(angle - math.pi / 6))
                            p5 = fitz.Point(p3[0] - headlen * math.cos(angle + math.pi / 6), p3[1] - headlen * math.sin(angle + math.pi / 6))
                            shape.draw_line(fitz.Point(*p3), p4)
                            shape.draw_line(fitz.Point(*p3), p5)

                            shape.finish(
                                color=leader_color,
                                width=leader_width,
                                stroke_opacity=stroke_opacity,
                                dashes=None,
                                lineCap=1, lineJoin=1,
                                closePath=False
                            )
                            shape.commit()
                        shape = page.new_shape()

                    def rotate_pt(px, py, ox, oy):
                        if node_rot == 0:
                            return px, py
                        dx = px - ox
                        dy = py - oy
                        rad = node_rot * math.pi / 180.0
                        rx = dx * math.cos(rad) - dy * math.sin(rad)
                        ry = dx * math.sin(rad) + dy * math.cos(rad)
                        return ox + rx, oy + ry

                    if (has_stroke and thickness > 0) or fill_color is not None:
                        minX = ux - node.get('padding', 5)
                        maxX = ux + (max_width/scale) + node.get('padding', 5)
                        minY = uy - node.get('padding', 5)
                        maxY = uy + (text_h/scale) + node.get('padding', 5)
                        pts = [
                            get_pt(*rotate_pt(minX, minY, ux, uy)),
                            get_pt(*rotate_pt(maxX, minY, ux, uy)),
                            get_pt(*rotate_pt(maxX, maxY, ux, uy)),
                            get_pt(*rotate_pt(minX, maxY, ux, uy))
                        ]

                        fitz_pts = [fitz.Point(p[0], p[1]) for p in pts]
                        if len(fitz_pts) > 0:
                            fitz_pts.append(fitz_pts[0])
                        shape.draw_polyline(fitz_pts)
                        shape.finish(
                            color=color if has_stroke and thickness > 0 else None,
                            fill=fill_color,
                            width=thickness,
                            stroke_opacity=stroke_opacity,
                            fill_opacity=fill_opacity,
                            dashes=dashes,
                            lineCap=1, lineJoin=1,
                            closePath=True
                        )
                        shape.commit()

                    baseline_ratio = node.get('baselineRatio')
                    if not isinstance(baseline_ratio, (int, float)) or isinstance(baseline_ratio, bool) or not (0.65 <= baseline_ratio <= 0.95):
                        baseline_ratio = 0.8

                    for idx, line in enumerate(lines):
                        l_ox = ux
                        l_oy = uy + idx * (font_size/scale)
                        y_adjusted = l_oy + (font_size/scale) * baseline_ratio

                        rx_unscaled, ry_unscaled = rotate_pt(l_ox, y_adjusted, ux, uy)
                        rx, ry = get_pt(rx_unscaled, ry_unscaled)

                        kwargs = {
                            "fontsize": font_size,
                            "fontname": "helv",
                            "color": tcolor,
                            "fill_opacity": stroke_opacity
                        }
                        if node_rot != 0:
                            kwargs["morph"] = (fitz.Point(rx, ry), fitz.Matrix(-node_rot))

                        page.insert_text(fitz.Point(rx, ry), line, **kwargs)

                elif ntype == 'BLUR':
                    if node_idx in precomputed_blurs:
                        rect, mosaic_bytes = precomputed_blurs[node_idx]
                        page.insert_image(rect, stream=mosaic_bytes, overlay=True)

                elif ntype == 'STEP':
                    cx, cy = get_pt(node['x'], node['y'])
                    radius = node.get('radius', 14) * scale
                    badge_color = color if color is not None else (0.937, 0.267, 0.267)
                    center = fitz.Point(cx, cy)

                    shape.draw_circle(center, radius + 1.5 * scale)
                    shape.finish(color=None, fill=(1.0, 1.0, 1.0), fill_opacity=0.92)
                    shape.commit()

                    shape = page.new_shape()
                    shape.draw_circle(center, radius)
                    shape.finish(color=None, fill=badge_color, fill_opacity=stroke_opacity)
                    shape.commit()

                    num_str = str(node.get('number', 1))
                    font_size = radius * 1.15
                    bold_font = fitz.Font("hebo")
                    tw = bold_font.text_length(num_str, fontsize=font_size)
                    tx = cx - tw / 2.0
                    ty = cy + font_size * 0.36
                    node_rot = node.get('rotation', 0)
                    kwargs = {
                        "fontsize": font_size,
                        "fontname": "hebo",
                        "color": (1.0, 1.0, 1.0),
                        "fill_opacity": stroke_opacity
                    }
                    if node_rot != 0:
                        kwargs["morph"] = (center, fitz.Matrix(-node_rot))
                    page.insert_text(fitz.Point(tx, ty), num_str, **kwargs)
            changed = True
        finally:
            if saved_rot != 0:
                page.set_rotation(saved_rot)

    return changed


def _apply_fit_to_sheet(doc, target_dims):
    """Centers every page onto a uniform target sheet (auto-matching portrait/landscape)."""
    tw, th = target_dims
    sheet_doc = fitz.open()
    for i in range(len(doc)):
        src_page = doc[i]
        src_w = src_page.rect.width
        src_h = src_page.rect.height
        if src_w <= 0 or src_h <= 0:
            sheet_doc.insert_pdf(doc, from_page=i, to_page=i)
            continue

        if src_w > src_h:
            sheet_w, sheet_h = max(tw, th), min(tw, th)
        else:
            sheet_w, sheet_h = min(tw, th), max(tw, th)

        scale = min(sheet_w / src_w, sheet_h / src_h)
        drawn_w = src_w * scale
        drawn_h = src_h * scale
        ox = (sheet_w - drawn_w) / 2.0
        oy = (sheet_h - drawn_h) / 2.0
        target_rect = fitz.Rect(ox, oy, ox + drawn_w, oy + drawn_h)

        new_page = sheet_doc.new_page(width=sheet_w, height=sheet_h)
        new_page.show_pdf_page(target_rect, doc, i, keep_proportion=True)
    return sheet_doc


def _finalize_pdf_with_fitz(
    pdf_path,
    valid_items,
    overlays,
    redact_blur,
    target_dims,
    fit_mode,
    add_bookmarks,
    meta_data,
    strip_meta,
    password,
    report,
    stats,
    apply_security_and_meta=True,
):
    """
    Runs the PyMuPDF post-processing pass on a pypdf-assembled PDF:
    1. Vector annotations & true blur redaction
    2. Fit-to-sheet uniform page sizing (after annotations so markups stay aligned)
    3. Bookmarks (level-1 + nested source PDF TOC)
    4. Metadata injection or complete stripping (including XMP XML)
    5. Final AES-256 Open Password encryption
    """
    doc = None
    try:
        doc = fitz.open(pdf_path)
        modified = False

        if overlays:
            if _apply_annotations_to_doc(doc, overlays, valid_items, redact_blur, report, stats):
                modified = True

        if target_dims is not None and fit_mode == 'sheet':
            new_doc = _apply_fit_to_sheet(doc, target_dims)
            doc.close()
            doc = new_doc
            modified = True

        if add_bookmarks and valid_items:
            toc = _build_bookmarks_toc(valid_items, report)
            if toc:
                doc.set_toc(toc)
                stats["bookmarksCreated"] += len(toc)
                modified = True

        if apply_security_and_meta:
            if strip_meta:
                doc.set_metadata({})
                try:
                    doc.del_xml_metadata()
                except Exception:
                    pass
                modified = True
            else:
                meta = {}
                if meta_data.get('title'):
                    meta['title'] = str(meta_data['title'])
                if meta_data.get('author'):
                    meta['author'] = str(meta_data['author'])
                if meta_data.get('subject'):
                    meta['subject'] = str(meta_data['subject'])
                if meta_data.get('keywords'):
                    meta['keywords'] = str(meta_data['keywords'])
                meta['producer'] = 'Combine+ Exporter'
                doc.set_metadata(meta)

            if password:
                modified = True

        if modified:
            fd, temp_path = tempfile.mkstemp(suffix=".pdf")
            os.close(fd)
            save_kwargs = {"garbage": 4, "deflate": True}
            if apply_security_and_meta and password:
                perms = int(
                    fitz.PDF_PERM_PRINT
                    | fitz.PDF_PERM_MODIFY
                    | fitz.PDF_PERM_COPY
                    | fitz.PDF_PERM_ANNOTATE
                    | fitz.PDF_PERM_FORM
                    | fitz.PDF_PERM_ACCESSIBILITY
                    | fitz.PDF_PERM_ASSEMBLE
                    | fitz.PDF_PERM_PRINT_HQ
                )
                save_kwargs.update({
                    "encryption": fitz.PDF_ENCRYPT_AES_256,
                    "user_pw": password,
                    "owner_pw": password,
                    "permissions": perms,
                })
                stats["encrypted"] = True

            doc.save(temp_path, **save_kwargs)
            doc.close()
            doc = None
            _safe_replace_file(temp_path, pdf_path, report)
        else:
            doc.close()
            doc = None
    except Exception as e:
        report["errors"].append(f"PDF post-processing failed: {str(e)}")
        print(f"PyMuPDF finalization failed: {e}\n{traceback.format_exc()}", file=sys.stderr)
    finally:
        if doc is not None:
            try:
                doc.close()
            except Exception:
                pass


def merge_pdfs_hybrid(input_data):
    items = input_data.get('items', [])
    raw_output = input_data.get('outputPath')
    resize_to_fit = input_data.get('resizeToFit', False)
    meta_data = input_data.get('metadata', {}) or {}
    export_options = input_data.get('exportOptions', {}) or {}
    annotation_overlay = input_data.get('annotationOverlay', None)

    output_path = raw_output
    if isinstance(raw_output, dict):
        if raw_output.get('canceled'):
            return {"fixes": [], "warnings": [], "errors": [], "stats": {}}
        output_path = raw_output.get('filePath', raw_output.get('filePaths', [''])[0])

    mode = (export_options.get('mode') or 'merge').lower()
    if mode not in ('merge', 'batch', 'split', 'images'):
        mode = 'merge'

    zip_output = bool(export_options.get('zipOutput', False)) and mode in ('batch', 'split', 'images')
    image_format = (export_options.get('imageFormat') or 'png').lower()
    if image_format not in ('png', 'jpg', 'jpeg', 'webp'):
        image_format = 'png'
    if image_format == 'jpeg':
        image_format = 'jpg'

    try:
        image_dpi = max(36, min(600, int(export_options.get('imageDpi', 150))))
    except (ValueError, TypeError):
        image_dpi = 150
    try:
        image_quality = max(10, min(100, int(export_options.get('imageQuality', 90))))
    except (ValueError, TypeError):
        image_quality = 90

    optimize, trigger_dpi, target_dpi, jpeg_quality = _resolve_compression(export_options)
    target_dims, fit_mode, page_size_name = _resolve_page_sizing(export_options, resize_to_fit, items)

    bookmarks_enabled = bool(export_options.get('bookmarks', False)) and mode == 'merge'
    password = str(export_options.get('password') or '')
    redact_blur = bool(export_options.get('redactBlur', True))
    strip_meta = bool(meta_data.get('strip', False))

    stats = {
        "mode": mode,
        "outputPath": output_path,
        "isDirectory": (mode in ('batch', 'split', 'images')) and (not zip_output),
        "zipOutput": zip_output,
        "imageFormat": image_format if mode == 'images' else None,
        "filesCreated": 0,
        "pagesExported": 0,
        "totalOutputBytes": 0,
        "imagesOptimized": 0,
        "bytesSaved": 0,
        "bookmarksCreated": 0,
        "encrypted": False,
        "redactedRegions": 0,
        "metadataStripped": strip_meta and mode != 'images',
    }
    report = {"fixes": [], "warnings": [], "errors": [], "stats": stats}

    def has_annotations_for(group_items):
        if not annotation_overlay:
            return False
        for it in group_items:
            pid = it.get('id')
            if pid and pid in annotation_overlay and annotation_overlay[pid].get('nodes'):
                return True
        return False

    def process_pdf_group(group_items, group_output_path, allow_optimize=True, allow_bookmarks=False, allow_security_meta=True):
        writer = PdfWriter()
        temp_files_to_delete = []
        valid_items = []

        try:
            for item in group_items:
                file_path = item.get('path')
                page_index = int(item.get('originalIndex', 0))
                try:
                    rotation = int(item.get('rot', 0) or 0)
                except (ValueError, TypeError):
                    rotation = 0

                if not file_path or not os.path.exists(file_path):
                    continue

                working_path = file_path
                working_page_index = page_index

                # 1. Optimize images with PyMuPDF
                if allow_optimize and optimize and has_fitz:
                    try:
                        working_path = optimize_pdf_fitz(
                            working_path, working_page_index, target_dpi, trigger_dpi, jpeg_quality, report, stats
                        )
                        temp_files_to_delete.append(working_path)
                        working_page_index = 0
                    except Exception as e:
                        report["warnings"].append(f"Image optimization skipped for a page: {str(e)}")
                        print(f"Fitz optimization failed for {file_path}: {e}", file=sys.stderr)

                # 2. Assemble page with PyPDF Writer
                try:
                    reader = PdfReader(working_path, strict=False)
                    if working_page_index >= len(reader.pages):
                        continue

                    source_page = reader.pages[working_page_index]
                    new_page = writer.add_page(source_page)

                    if rotation != 0:
                        new_page.rotate(rotation)

                    # Match Width scaling in PyPDF (preserves aspect ratio & zero-offset coordinate space)
                    if target_dims is not None and fit_mode == 'width' and mode != 'images':
                        visual_width, _ = _get_visual_page_dims(new_page, 0)
                        target_w = float(target_dims[0])
                        if visual_width > 0 and abs(visual_width - target_w) > 1.0:
                            scale = target_w / visual_width
                            new_page.scale_by(scale)

                    valid_items.append(item)
                except Exception as e:
                    report["errors"].append(f"Merge error: {str(e)}")
                    print(f"Error merging {file_path} page {page_index}: {e}", file=sys.stderr)

            if not valid_items:
                return valid_items

            # 3. Metadata & Trailer ID
            doc_id = uuid.uuid4().hex.encode('ascii')
            if allow_security_meta and not strip_meta:
                writer_meta = {}
                if meta_data.get('title'):
                    writer_meta["/Title"] = str(meta_data['title'])
                if meta_data.get('author'):
                    writer_meta["/Author"] = str(meta_data['author'])
                if meta_data.get('subject'):
                    writer_meta["/Subject"] = str(meta_data['subject'])
                if meta_data.get('keywords'):
                    writer_meta["/Keywords"] = str(meta_data['keywords'])
                writer_meta["/Producer"] = "Combine+ Exporter"
                writer.add_metadata(writer_meta)

            if doc_id:
                writer._ID = ArrayObject([ByteStringObject(doc_id), ByteStringObject(doc_id)])

            # Fallback when PyMuPDF is unavailable: flat bookmarks & pypdf AES-256 encryption
            if not has_fitz:
                if allow_bookmarks:
                    seen_sec = None
                    for idx, it in enumerate(valid_items):
                        sk = it.get('parentId') or it.get('parentName') or f"item_{idx}"
                        if sk != seen_sec:
                            seen_sec = sk
                            title = os.path.splitext(it.get('parentName') or 'Document')[0] or 'Document'
                            writer.add_outline_item(title, idx)
                            stats["bookmarksCreated"] += 1
                if allow_security_meta and password:
                    try:
                        writer.encrypt(user_password=password, owner_password=password, algorithm="AES-256")
                        stats["encrypted"] = True
                    except Exception:
                        try:
                            writer.encrypt(user_password=password, owner_password=password, algorithm="RC4-128")
                            stats["encrypted"] = True
                            report["warnings"].append("Used RC4-128 encryption fallback because PyMuPDF/cryptography is unavailable.")
                        except Exception as enc_err:
                            report["errors"].append(f"Password encryption failed: {str(enc_err)}")

            with open(group_output_path, 'wb') as f:
                writer.write(f)

        finally:
            for tf in temp_files_to_delete:
                if os.path.exists(tf):
                    try:
                        os.remove(tf)
                    except Exception:
                        pass

        # 4. PyMuPDF Finalization Pass (annotations, true redaction, Fit-to-Sheet, nested bookmarks, metadata strip, AES-256 encryption)
        group_has_annots = has_annotations_for(valid_items)
        if group_has_annots and not has_fitz:
            report["warnings"].append("PyMuPDF is not installed. Annotations were skipped.")

        needs_fitz = has_fitz and (
            group_has_annots
            or (target_dims is not None and fit_mode == 'sheet' and mode != 'images')
            or allow_bookmarks
            or (allow_security_meta and (strip_meta or bool(password)))
        )

        if needs_fitz:
            _finalize_pdf_with_fitz(
                pdf_path=group_output_path,
                valid_items=valid_items,
                overlays=annotation_overlay if group_has_annots else None,
                redact_blur=redact_blur,
                target_dims=target_dims if mode != 'images' else None,
                fit_mode=fit_mode,
                add_bookmarks=allow_bookmarks,
                meta_data=meta_data,
                strip_meta=strip_meta,
                password=password,
                report=report,
                stats=stats,
                apply_security_and_meta=allow_security_meta,
            )

        return valid_items

    def write_zip_from_dir(source_dir, zip_dest_path, files_to_pack):
        parent_dir = os.path.dirname(zip_dest_path)
        if parent_dir and not os.path.exists(parent_dir):
            os.makedirs(parent_dir, exist_ok=True)
        with zipfile.ZipFile(zip_dest_path, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
            for fpath in files_to_pack:
                if os.path.exists(fpath):
                    zf.write(fpath, arcname=os.path.basename(fpath))

    created_files = []
    staging_dir = None

    try:
        if mode == 'merge':
            parent_dir = os.path.dirname(output_path)
            if parent_dir and not os.path.exists(parent_dir):
                os.makedirs(parent_dir, exist_ok=True)

            valid = process_pdf_group(
                items,
                output_path,
                allow_optimize=True,
                allow_bookmarks=bookmarks_enabled,
                allow_security_meta=True,
            )
            if os.path.exists(output_path):
                created_files.append(output_path)
            stats["pagesExported"] = len(valid)
            stats["filesCreated"] = len(created_files)
            stats["totalOutputBytes"] = os.path.getsize(output_path) if os.path.exists(output_path) else 0

        elif mode == 'batch':
            groups = []
            group_map = {}
            for idx, it in enumerate(items):
                gkey = it.get('parentId') or it.get('parentName') or f'Merged_Document_{idx}'
                gname = it.get('parentName') or 'Merged Document.pdf'
                if gkey not in group_map:
                    entry = {'name': gname, 'items': []}
                    group_map[gkey] = entry
                    groups.append(entry)
                group_map[gkey]['items'].append(it)

            if zip_output:
                staging_dir = tempfile.mkdtemp(prefix="combine_batch_")
                dest_dir = staging_dir
            else:
                if not os.path.exists(output_path):
                    os.makedirs(output_path, exist_ok=True)
                dest_dir = output_path

            used_names = set()
            for grp in groups:
                base_name = os.path.splitext(grp['name'])[0] or grp['name']
                out_file = _unique_filepath(dest_dir, f"{base_name}_exported", ".pdf", used_names)
                valid = process_pdf_group(
                    grp['items'],
                    out_file,
                    allow_optimize=True,
                    allow_bookmarks=False,
                    allow_security_meta=True,
                )
                if valid and os.path.exists(out_file):
                    created_files.append(out_file)
                    stats["pagesExported"] += len(valid)

            if zip_output:
                write_zip_from_dir(dest_dir, output_path, created_files)
                stats["filesCreated"] = len(created_files)
                stats["totalOutputBytes"] = os.path.getsize(output_path) if os.path.exists(output_path) else 0
            else:
                stats["filesCreated"] = len(created_files)
                stats["totalOutputBytes"] = sum(os.path.getsize(f) for f in created_files if os.path.exists(f))

        elif mode == 'split':
            if zip_output:
                staging_dir = tempfile.mkdtemp(prefix="combine_split_")
                dest_dir = staging_dir
            else:
                if not os.path.exists(output_path):
                    os.makedirs(output_path, exist_ok=True)
                dest_dir = output_path

            pad = max(2, len(str(len(items))))
            used_names = set()
            for idx, it in enumerate(items, start=1):
                parent_base = os.path.splitext(it.get('parentName') or 'page')[0] or 'page'
                out_file = _unique_filepath(dest_dir, f"{str(idx).zfill(pad)}_{parent_base}", ".pdf", used_names)
                valid = process_pdf_group(
                    [it],
                    out_file,
                    allow_optimize=True,
                    allow_bookmarks=False,
                    allow_security_meta=True,
                )
                if valid and os.path.exists(out_file):
                    created_files.append(out_file)
                    stats["pagesExported"] += len(valid)

            if zip_output:
                write_zip_from_dir(dest_dir, output_path, created_files)
                stats["filesCreated"] = len(created_files)
                stats["totalOutputBytes"] = os.path.getsize(output_path) if os.path.exists(output_path) else 0
            else:
                stats["filesCreated"] = len(created_files)
                stats["totalOutputBytes"] = sum(os.path.getsize(f) for f in created_files if os.path.exists(f))

        elif mode == 'images':
            if not has_fitz:
                report["errors"].append("PyMuPDF is required for exporting pages as images.")
                return report

            if zip_output:
                staging_dir = tempfile.mkdtemp(prefix="combine_imgs_")
                dest_dir = staging_dir
            else:
                if not os.path.exists(output_path):
                    os.makedirs(output_path, exist_ok=True)
                dest_dir = output_path

            fd, temp_pdf = tempfile.mkstemp(suffix=".pdf")
            os.close(fd)
            try:
                valid = process_pdf_group(
                    items,
                    temp_pdf,
                    allow_optimize=False,
                    allow_bookmarks=False,
                    allow_security_meta=False,
                )
                if valid and os.path.exists(temp_pdf):
                    pad = max(2, len(str(len(valid))))
                    used_names = set()
                    ext = f".{image_format}"
                    with fitz.open(temp_pdf) as img_doc:
                        for idx, page in enumerate(img_doc):
                            it = valid[idx] if idx < len(valid) else {}
                            parent_base = os.path.splitext(it.get('parentName') or 'page')[0] or 'page'
                            out_img = _unique_filepath(dest_dir, f"{str(idx + 1).zfill(pad)}_{parent_base}", ext, used_names)

                            pix = page.get_pixmap(dpi=image_dpi, alpha=False)
                            pil_img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)

                            if image_format == 'png':
                                pil_img.save(out_img, format='PNG', optimize=True)
                            elif image_format == 'jpg':
                                pil_img.save(out_img, format='JPEG', quality=image_quality, optimize=True)
                            elif image_format == 'webp':
                                pil_img.save(out_img, format='WEBP', quality=image_quality)

                            created_files.append(out_img)
                            stats["pagesExported"] += 1
            finally:
                if os.path.exists(temp_pdf):
                    try:
                        os.remove(temp_pdf)
                    except Exception:
                        pass

            if zip_output:
                write_zip_from_dir(dest_dir, output_path, created_files)
                stats["filesCreated"] = len(created_files)
                stats["totalOutputBytes"] = os.path.getsize(output_path) if os.path.exists(output_path) else 0
            else:
                stats["filesCreated"] = len(created_files)
                stats["totalOutputBytes"] = sum(os.path.getsize(f) for f in created_files if os.path.exists(f))

        # Summarize high-level report fixes
        if target_dims is not None and mode != 'images':
            size_label = {'a4': 'A4', 'letter': 'US Letter', 'match_first': 'Match First Page'}.get(page_size_name, page_size_name)
            fit_label = 'Fit to Sheet' if fit_mode == 'sheet' else 'Match Width'
            report["fixes"].append(f"Resized pages to {size_label} ({fit_label})")
        if stats["bookmarksCreated"] > 0:
            report["fixes"].append(f"Generated {stats['bookmarksCreated']} PDF bookmark(s)")
        if stats["redactedRegions"] > 0:
            report["fixes"].append(f"Permanently redacted {stats['redactedRegions']} blurred region(s)")
        if stats["metadataStripped"]:
            report["fixes"].append("Stripped all document metadata")
        if stats["encrypted"]:
            report["fixes"].append("Encrypted output PDF(s) with AES-256 password protection")
        if zip_output and os.path.exists(output_path):
            report["fixes"].append(f"Packaged {stats['filesCreated']} file(s) into ZIP archive")

    finally:
        if staging_dir and os.path.exists(staging_dir):
            try:
                shutil.rmtree(staging_dir, ignore_errors=True)
            except Exception:
                pass

    return report


if __name__ == "__main__":
    try:
        if len(sys.argv) < 2:
            print(json.dumps({"success": False, "error": "No input data provided"}))
            sys.exit(1)

        input_str = sys.argv[1]

        # Handle file paths directly to bypass OS command line length limits
        if os.path.isfile(input_str):
            with open(input_str, 'r', encoding='utf-8') as f:
                data = json.load(f)
        else:
            data = json.loads(input_str)

        rep = merge_pdfs_hybrid(data)

        print(json.dumps({"success": True, "report": rep}))

    except Exception as e:
        print(f"Engine failed: {e}\n{traceback.format_exc()}", file=sys.stderr)
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)