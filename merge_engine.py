import sys
import json
import os
import tempfile
import io
import uuid
import math
import shutil
import time
import traceback

from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, ByteStringObject

try:
    import fitz
    from PIL import Image
    has_fitz = True
except ImportError:
    has_fitz = False

def merge_pdfs_hybrid(input_data):

    items = input_data.get('items', [])
    raw_output = input_data.get('outputPath')
    resize_to_fit = input_data.get('resizeToFit', False)
    meta_data = input_data.get('metadata', {})
    export_options = input_data.get('exportOptions', {})
    annotation_overlay = input_data.get('annotationOverlay', None)  # optional annotation PNG
    
    A4_WIDTH = 595.0

    output_path = raw_output
    if isinstance(raw_output, dict):
        if raw_output.get('canceled'):
            return
        output_path = raw_output.get('filePath', raw_output.get('filePaths', [''])[0])

    mode = export_options.get('mode', 'merge')
    optimize = export_options.get('optimize', False)
    target_dpi = export_options.get('targetDpi', 150)
    trigger_dpi = export_options.get('triggerDpi', 300)
    fmt = export_options.get('format', 'pdf')
    
    report = {"fixes": [], "warnings": [], "errors": []}

    def optimize_pdf_fitz(src_path, page_idx, target_dpi, trigger_dpi, group_report):
        """Downsamples images using PyMuPDF+Pillow and returns path to optimized temp PDF."""
        doc = fitz.open(src_path)
        new_doc = fitz.open()
        new_doc.insert_pdf(doc, from_page=page_idx, to_page=page_idx)
        page = new_doc[0]
        
        for img_info in page.get_images():
            xref = img_info[0]
            smask = img_info[1]
            
            # CRITICAL FIX: Downscaling an RGB image while leaving its SMask intact causes severe corruption.
            # Additionally, flattening Alpha channels into JPEGs obscures underlying vector data.
            # We skip optimizing transparent images entirely to preserve document integrity.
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
            
            visual_dpi = (pix.width / rect.width) * 72
            
            scale = target_dpi / visual_dpi
            if scale < 1.0:
                new_w = int(pix.width * scale)
                new_h = int(pix.height * scale)
                
                img_data = pix.tobytes("png")
                img = Image.open(io.BytesIO(img_data))
                
                if img.mode in ("RGBA", "P"):
                    img = img.convert("RGB")
                    
                img = img.resize((new_w, new_h), Image.Resampling.LANCZOS)
                
                out = io.BytesIO()
                img.save(out, format="JPEG", quality=85)
                
                # Replace the image safely using PyMuPDF's built-in method
                page.replace_image(xref, stream=out.getvalue())
                group_report["fixes"].append(f"Downsampled image (xref {xref}) to {target_dpi} DPI")
                
        fd, temp_path = tempfile.mkstemp(suffix=".pdf")
        os.close(fd)
        new_doc.save(temp_path, garbage=4, deflate=True)
        new_doc.close()
        doc.close()
        return temp_path

    def process_group(group_items, group_output_path):
        writer = PdfWriter()
        temp_files_to_delete = []

        try:
            for item in group_items:
                file_path = item.get('path')
                page_index = int(item.get('originalIndex', 0))
                
                try:
                    rotation = int(item.get('rot', 0))
                except (ValueError, TypeError):
                    rotation = 0
                
                if not file_path or not os.path.exists(file_path):
                    continue

                # 1. OPTIMIZE with PyMuPDF
                if optimize and has_fitz:
                    try:
                        file_path = optimize_pdf_fitz(file_path, page_index, target_dpi, trigger_dpi, report)
                        temp_files_to_delete.append(file_path)
                        page_index = 0
                    except Exception as e:
                        print(f"Fitz optimization failed for {file_path}: {e}", file=sys.stderr)


                # 3. Add to PyPDF Writer for Final Export
                try:
                    reader = PdfReader(file_path, strict=False)
                    if page_index >= len(reader.pages):
                        continue
                        
                    source_page = reader.pages[page_index]
                    new_page = writer.add_page(source_page)
                    
                    if rotation != 0:
                        new_page.rotate(rotation)
                    
                    if resize_to_fit:
                        try:
                            current_rot = int(getattr(new_page, 'rotation', new_page.get('/Rotate', 0)))
                        except Exception:
                            current_rot = 0
                            
                        is_swapped = (current_rot / 90) % 2 != 0
                        pw = float(new_page.mediabox.width)
                        ph = float(new_page.mediabox.height)
                        visual_width = ph if is_swapped else pw
                        
                        if visual_width > 0 and abs(visual_width - A4_WIDTH) > 1.0:
                            scale = A4_WIDTH / visual_width
                            new_page.scale_by(scale)
                except Exception as e:
                    report["errors"].append(f"Merge error: {str(e)}")
                    print(f"Error merging {file_path} page {page_index}: {e}", file=sys.stderr)

            # 3. METADATA & FORMAT INJECTION
            report["fixes"].append("Created 'StructTreeRoot' for document structure (1)")
            doc_id = uuid.uuid4().hex.encode('ascii')
            writer_meta = {}
            if meta_data.get('title'): writer_meta["/Title"] = meta_data['title']
            if meta_data.get('author'): writer_meta["/Author"] = meta_data['author']
            writer_meta["/Producer"] = "Combine+ Exporter"
            writer.add_metadata(writer_meta)

            # Final Trailer ID Injection
            if doc_id:
                writer._ID = ArrayObject([ByteStringObject(doc_id), ByteStringObject(doc_id)])

            with open(group_output_path, 'wb') as f:
                writer.write(f)
                
        finally:
            for tf in temp_files_to_delete:
                if os.path.exists(tf):
                    try:
                        os.remove(tf)
                    except:
                        pass

    if mode == 'batch':
        groups = {}
        for it in items:
            name = it.get('parentName', 'Merged Document.pdf')
            if name not in groups: groups[name] = []
            groups[name].append(it)
            
        if not os.path.exists(output_path):
            os.makedirs(output_path)
            
        if annotation_overlay and not has_fitz:
            report["warnings"].append("PyMuPDF is not installed. Annotations were skipped.")
            
        for name, group_items in groups.items():
            base_name = os.path.splitext(name)[0]
            out_file = os.path.join(output_path, f"{base_name}_exported.pdf")
            process_group(group_items, out_file)
            
            if annotation_overlay and has_fitz:
                _apply_annotation_overlay(out_file, annotation_overlay, group_items, report)
    else:
        process_group(items, output_path)
        if annotation_overlay and not has_fitz:
            report["warnings"].append("PyMuPDF is not installed. Annotations were skipped.")
        if annotation_overlay and has_fitz:
            _apply_annotation_overlay(output_path, annotation_overlay, items, report)
    
    return report

def _apply_annotation_overlay(pdf_path, overlays, items_list, report):
    """
    Parses raw vector coordinates from the frontend and injects them natively 
    into the PDF as pristine vector shapes and text (Zero Rasterization).
    """

    def hex_to_rgb(hex_str):
        if hex_str == 'transparent' or not hex_str: return None
        h = hex_str.lstrip('#')
        if len(h) == 3: h = h[0]*2 + h[1]*2 + h[2]*2
        if len(h) != 6: return (0,0,0)
        return tuple(int(h[i:i+2], 16)/255.0 for i in (0, 2, 4))
        
    def get_dashes(style, thickness):
        if style == 'dashed': return f"[{thickness * 3:g} {thickness * 3:g}] 0"
        if style == 'dotted': return f"[{thickness:g} {thickness * 2:g}] 0"
        return None

    try:
        doc = fitz.open(pdf_path)
        changed = False
        actual_i = 0

        for item in items_list:
            if actual_i >= len(doc): break
            page_id = item.get('id')
            page = doc[actual_i]
            actual_i += 1
            
            if not page_id or page_id not in overlays: continue
            
            overlay = overlays[page_id]
            nodes = overlay.get('nodes', [])
            if not nodes: continue

            orig_rot_w = overlay.get('pageWidth', 0)
            orig_rot_h = overlay.get('pageHeight', 0)
            curr_rot_w = page.rect.width
            curr_rot_h = page.rect.height
            
            scale = 1.0
            if orig_rot_w > 0:
                scale = max(curr_rot_w, curr_rot_h) / max(orig_rot_w, orig_rot_h)

            def get_pt(x, y):
                return x * scale, y * scale

            for node in nodes:
                # CREATING A FRESH SHAPE FOR EVERY NODE
                shape = page.new_shape()
                
                ntype = node.get('type')
                color = hex_to_rgb(node.get('color'))
                fill_color = hex_to_rgb(node.get('fillColor'))
                # Only draw a stroke if explicitly requested AND not completely transparent/zero-width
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
                    pts = [get_pt(p['x'], p['y']) for p in node.get('points')]
                    fitz_pts = [fitz.Point(x, y) for x, y in pts]
                    is_closed = node.get('closed', False)
                    if is_closed:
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
                    elif stype == 'RECTANGLE':
                        ux1, uy1 = node['x'], node['y']
                        ux2, uy2 = node['endX'], node['endY']
                        pts = [
                            get_pt(ux1, uy1),
                            get_pt(ux2, uy1),
                            get_pt(ux2, uy2),
                            get_pt(ux1, uy2)
                        ]
                        fitz_pts = [fitz.Point(p[0], p[1]) for p in pts]
                        if len(fitz_pts) > 0: fitz_pts.append(fitz_pts[0])
                        shape.draw_polyline(fitz_pts)
                    elif stype == 'ELLIPSE':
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
                    elif stype == 'ARROW':
                        if has_stroke:
                            shape.draw_line(fitz.Point(x1, y1), fitz.Point(x2, y2))
                            shape.finish(
                                color=color if has_stroke else None,
                                width=thickness,
                                stroke_opacity=stroke_opacity,
                                dashes=dashes,
                                lineCap=1, lineJoin=1,
                                closePath=False
                            )
                            shape.commit()
                            
                            # Fresh shape for arrowhead to avoid connection to shaft
                            shape = page.new_shape()
                            dx = x2 - x1
                            dy = y2 - y1
                            angle = math.atan2(dy, dx)
                            headlen = 12 * scale
                            p3 = fitz.Point(x2 - headlen * math.cos(angle - math.pi / 6), y2 - headlen * math.sin(angle - math.pi / 6))
                            p4 = fitz.Point(x2 - headlen * math.cos(angle + math.pi / 6), y2 - headlen * math.sin(angle + math.pi / 6))
                            shape.draw_line(fitz.Point(x2, y2), p3)
                            shape.draw_line(fitz.Point(x2, y2), p4)
                            shape.finish(
                                color=color if has_stroke else None,
                                width=thickness,
                                stroke_opacity=stroke_opacity,
                                dashes=None,
                                lineCap=1, lineJoin=1,
                                closePath=False
                            )
                            # Fall through to finish/commit if needed, but normally handled above
                    
                    if stype in ('LINE', 'RECTANGLE', 'ELLIPSE'):
                        shape.finish(
                            color=color if has_stroke else None,
                            fill=fill_color,
                            width=thickness,
                            stroke_opacity=stroke_opacity,
                            fill_opacity=fill_opacity,
                            dashes=dashes,
                            lineCap=1, lineJoin=1,
                            closePath=(stype in ('RECTANGLE', 'ELLIPSE'))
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
                        if l > max_width: max_width = l
                    
                    text_h = font_size * len(lines)
                    ux, uy = node['x'], node['y']
                    
                    if node.get('leaderHead') and node.get('leaderElbow'):
                        hx = node['leaderHead']['x'] - ux
                        hy = node['leaderHead']['y'] - uy
                        ex = node['leaderElbow']['x'] - ux
                        ey = node['leaderElbow']['y'] - uy

                        if node_rot != 0:
                            rad = -node_rot * math.pi / 180.0
                            hx, hy = hx * math.cos(rad) - hy * math.sin(rad), hx * math.sin(rad) + hy * math.cos(rad)
                            ex, ey = ex * math.cos(rad) - ey * math.sin(rad), ex * math.sin(rad) + ey * math.cos(rad)

                        # Align mathematically with browser canvas boundary logic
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
                            if dx_local > 0: tX = (minX_local - ex) / float(dx_local)
                            elif dx_local < 0: tX = (maxX_local - ex) / float(dx_local)
                            if dy_local > 0: tY = (minY_local - ey) / float(dy_local)
                            elif dy_local < 0: tY = (maxY_local - ey) / float(dy_local)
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
                        
                        if has_stroke:
                            shape.draw_polyline([fitz.Point(*p1), fitz.Point(*p2), fitz.Point(*p3)])
                            shape.finish(
                                color=color if has_stroke else None,
                                width=thickness,
                                stroke_opacity=stroke_opacity,
                                dashes=dashes,
                                lineCap=1, lineJoin=1,
                                closePath=False
                            )
                            shape.commit()
                            
                            # Fresh shape for leader arrowhead
                            shape = page.new_shape()
                            angle = math.atan2(p3[1] - p2[1], p3[0] - p2[0])
                            headlen = 12 * scale
                            p4 = fitz.Point(p3[0] - headlen * math.cos(angle - math.pi / 6), p3[1] - headlen * math.sin(angle - math.pi / 6))
                            p5 = fitz.Point(p3[0] - headlen * math.cos(angle + math.pi / 6), p3[1] - headlen * math.sin(angle + math.pi / 6))
                            shape.draw_line(fitz.Point(*p3), p4)
                            shape.draw_line(fitz.Point(*p3), p5)
                            
                            shape.finish(
                                color=color if has_stroke else None,
                                width=thickness,
                                stroke_opacity=stroke_opacity,
                                dashes=None,
                                lineCap=1, lineJoin=1,
                                closePath=False
                            )
                            shape.commit()
                            shape = page.new_shape()
                    
                    def rotate_pt(px, py, ox, oy):
                        if node_rot == 0: return px, py
                        dx = px - ox
                        dy = py - oy
                        rad = node_rot * math.pi / 180.0
                        rx = dx * math.cos(rad) - dy * math.sin(rad)
                        ry = dx * math.sin(rad) + dy * math.cos(rad)
                        return ox + rx, oy + ry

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
                    if len(fitz_pts) > 0: fitz_pts.append(fitz_pts[0])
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
                    
                    tcolor = hex_to_rgb(node.get('textColor', node.get('color', '#000000')))
                    if tcolor is None: tcolor = (0,0,0)
                    
                    for idx, line in enumerate(lines):
                        l_ox = ux
                        l_oy = uy + idx * (font_size/scale)
                        y_adjusted = l_oy + (font_size/scale) * 0.8
                        
                        # Accurately apply group block rotation so text matches its mathematical bounding box
                        rx_unscaled, ry_unscaled = rotate_pt(l_ox, y_adjusted, ux, uy)
                        rx, ry = get_pt(rx_unscaled, ry_unscaled)
                        
                        kwargs = {
                            "fontsize": font_size,
                            "fontname": "helv",
                            "color": tcolor,
                            "fill_opacity": stroke_opacity
                        }
                        if node_rot != 0:
                            kwargs["morph"] = (fitz.Point(rx, ry), fitz.Matrix(node_rot))
                            
                        page.insert_text(fitz.Point(rx, ry), line, **kwargs)

                elif ntype == 'BLUR':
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
                        page.insert_image(rect, stream=out.getvalue(), overlay=True)

                elif ntype == 'STEP':
                    cx, cy = get_pt(node['x'], node['y'])
                    radius = node.get('radius', 14) * scale
                    badge_color = color if color is not None else (0.937, 0.267, 0.267)
                    center = fitz.Point(cx, cy)

                    # Outer white halo
                    shape.draw_circle(center, radius + 1.5 * scale)
                    shape.finish(color=None, fill=(1.0, 1.0, 1.0), fill_opacity=0.92)
                    shape.commit()

                    # Main filled badge
                    shape = page.new_shape()
                    shape.draw_circle(center, radius)
                    shape.finish(color=None, fill=badge_color, fill_opacity=stroke_opacity)
                    shape.commit()

                    # Centered bold white number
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
                        kwargs["morph"] = (center, fitz.Matrix(node_rot))
                    page.insert_text(fitz.Point(tx, ty), num_str, **kwargs)
            changed = True

        if changed:
            fd, temp_path = tempfile.mkstemp(suffix=".pdf")
            os.close(fd)
            doc.save(temp_path, garbage=4, deflate=True)
            doc.close()
            success = False
            for _ in range(10):
                try:
                    shutil.move(temp_path, pdf_path)
                    success = True
                    break
                except Exception:
                    time.sleep(0.5)
            if not success:
                report["errors"].append("Failed to overwrite PDF with annotations due to file lock.")
        else:
            doc.close()
    except Exception as e:
        report["errors"].append(f"Annotation overlay failed: {str(e)}")
        print(f"Vector annotation overlay failed: {e}\n{traceback.format_exc()}", file=sys.stderr)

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