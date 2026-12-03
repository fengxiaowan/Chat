# -*- coding: utf-8 -*-
# 统一文档解析：把各种格式抽成「正文 + 内嵌图片 + 页数」。
#
# 用法：python doc-extract.py <文件> <输出目录>
# 输出：<输出目录>/text.txt        （UTF-8 正文）
#       <输出目录>/images/img_000.png ...（内嵌图片，按出现顺序）
#       <输出目录>/result.json     （{"ok":true,"textChars":N,"images":N,"kind":"docx"}）
#
# 策略（按「稳妥 > 依赖少」排序）：
#   .docx           python-docx 直接解析（正文 + 内嵌图片），不依赖 Office
#   .pdf            pypdf 全页抽文字（扫描版无文字层则如实报告）
#   .txt/.md/...    直接读（自动探测编码）
#   .doc/.mht/.html/.rtf/.odt   本机 Word COM 另存为（正文 + 图片），Windows 上一般都有 Office
#   其他            尝试 Word COM，再失败就明确报错

import json
import os
import sys
import traceback


def out_json(outdir, obj):
    with open(os.path.join(outdir, "result.json"), "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)


def clean_text(s):
    s = (s or "").replace("\r\n", "\n").replace("\r", "\n")
    # 压缩连续空行，保留段落结构
    lines = [ln.rstrip() for ln in s.split("\n")]
    out = []
    blank = 0
    for ln in lines:
        if not ln.strip():
            blank += 1
            if blank > 1:
                continue
        else:
            blank = 0
        out.append(ln)
    return "\n".join(out).strip()


def extract_docx(path, outdir):
    from docx import Document
    from docx.oxml.ns import qn

    doc = Document(path)
    imgdir = os.path.join(outdir, "images")
    os.makedirs(imgdir, exist_ok=True)

    # 按正文顺序输出文字；遇到图片落一个占位标记，后面再把图挂上
    parts = []
    img_idx = 0
    body = doc.element.body
    for child in body.iterchildren():
        tag = child.tag
        if tag == qn("w:p"):
            para_text = "".join(
                (t.text or "") for t in child.iter(qn("w:t"))
            )
            # 检查这个段落里有没有图片
            blips = list(child.iter(qn("a:blip")))
            has_img = bool(blips)
            if para_text.strip():
                parts.append(para_text)
            if has_img:
                for _ in blips:  # 一般一张，少数多张
                    img_idx += 1
                    parts.append("〔图 %d〕" % img_idx)
        elif tag == qn("w:tbl"):
            # 表格：按行用 | 分隔，尽量保留可读性
            for row in child.iter(qn("w:tr")):
                cells = []
                for cell in row.iter(qn("w:tc")):
                    cells.append("".join((t.text or "") for t in cell.iter(qn("w:t"))))
                if any(c.strip() for c in cells):
                    parts.append(" | ".join(cells))

    # 提取图片（按 rels 顺序，和正文占位大致对应）
    rels = doc.part.rels if hasattr(doc.part, "rels") else {}
    imgs = [r for r in rels.values() if "image" in r.reltype]
    saved = 0
    for r in imgs:
        try:
            blob = r.target_part.blob
            ext = (r.target_part.partname.ext or "png").lstrip(".").lower()
            if ext in ("jpeg", "jpg"):
                ext = "jpg"
            saved += 1
            with open(os.path.join(imgdir, "img_%03d.%s" % (saved, ext)), "wb") as f:
                f.write(blob)
        except Exception:
            pass

    text = clean_text("\n".join(parts))
    # 真实页数：Word 能算时用它（否则 None，交给前端按字数估）
    pages = None
    try:
        import win32com.client
        word = win32com.client.DispatchEx("Word.Application")
        word.Visible = False
        word.DisplayAlerts = 0
        try:
            d = word.Documents.Open(os.path.abspath(path), False, True)
            pages = int(d.ComputeStatistics(2))  # wdStatisticPages
            d.Close(0)
        finally:
            word.Quit()
    except Exception:
        pages = None
    return {"text": text, "images": saved, "kind": "docx", "pages": pages}


def extract_pdf(path, outdir):
    from pypdf import PdfReader

    reader = PdfReader(path)
    pages = []
    for p in reader.pages:
        try:
            pages.append(p.extract_text() or "")
        except Exception:
            pages.append("")
    text = clean_text("\n\n".join(pages))
    return {"text": text, "images": 0, "kind": "pdf", "pages": len(reader.pages)}


def extract_text_file(path, outdir):
    raw = open(path, "rb").read()
    for enc in ("utf-8-sig", "utf-8", "gb18030", "gbk", "big5", "latin-1"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        text = raw.decode("utf-8", errors="replace")
    return {"text": clean_text(text), "images": 0, "kind": "text"}


def extract_word_com(path, outdir):
    """用本机 Word（COM）打开任何 Office 能认的格式，另存为 docx，再走 docx 解析。
    这样内嵌图片也能被 python-docx 抽出来，不依赖 Word 的 HTML 导出。"""
    import win32com.client  # pywin32
    word = win32com.client.DispatchEx("Word.Application")
    word.Visible = False
    word.DisplayAlerts = 0
    tmp_docx = os.path.join(outdir, "_converted.docx")
    pages = None
    try:
        doc = word.Documents.Open(os.path.abspath(path), False, True)
        try:
            pages = int(doc.ComputeStatistics(2))
        except Exception:
            pages = None
        # 16 = wdFormatXMLDocument (docx)
        doc.SaveAs2(tmp_docx, 16)
        doc.Close(0)
    finally:
        try:
            word.Quit()
        except Exception:
            pass
    r = extract_docx(tmp_docx, outdir)
    try:
        r["pages"] = pages
    except Exception:
        pass
    return r


def extract_mht(path, outdir):
    """MHT（单文件网页）用 email 解析：HTML 部分抽正文，图片部分落盘。
    不依赖 Office。"""
    import email
    from email import policy
    import re

    msg = email.message_from_bytes(open(path, "rb").read(), policy=policy.default)
    html = ""
    image_count = 0
    imgdir = os.path.join(outdir, "images")
    os.makedirs(imgdir, exist_ok=True)
    for part in msg.walk():
        ctype = part.get_content_type()
        if ctype.startswith("text/html") and not html:
            try:
                html = part.get_content()
            except Exception:
                payload = part.get_payload(decode=True) or b""
                html = payload.decode("utf-8", errors="replace")
        elif ctype.startswith("image/"):
            try:
                data = part.get_payload(decode=True) or b""
                if data:
                    image_count += 1
                    ext = ctype.split("/")[-1].split("+")[0]
                    with open(os.path.join(imgdir, "img_%03d.%s" % (image_count, ext)), "wb") as f:
                        f.write(data)
            except Exception:
                pass
    # 只取 <body> 正文，避免把 <head> 里的 Office 元数据当正文
    mbody = re.search(r"(?is)<body[^>]*>(.*?)</body>", html)
    if mbody:
        html = mbody.group(1)
    # 去标签取正文
    text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", html)
    text = re.sub(r"(?i)<br\s*/?>", "\n", text)
    text = re.sub(r"(?i)</(p|div|tr|li|h[1-6])>", "\n", text)
    # 图片位置留占位标记，和 docx 一致
    text = re.sub(r"(?is)<img[^>]*>", "〔图〕", text)
    text = re.sub(r"(?is)<[^>]+>", " ", text)
    import html as htmlmod
    text = htmlmod.unescape(text)
    text = re.sub(r"[ \t]+", " ", text)
    return {"text": clean_text(text), "images": image_count, "kind": "mht"}


def main():
    if len(sys.argv) < 3:
        print("usage: doc-extract.py <file> <outdir>")
        return 2
    path = sys.argv[1]
    outdir = sys.argv[2]
    os.makedirs(outdir, exist_ok=True)
    ext = os.path.splitext(path)[1].lower().lstrip(".")
    try:
        if ext == "docx" or ext == "docm":
            r = extract_docx(path, outdir)
        elif ext == "pdf":
            r = extract_pdf(path, outdir)
        elif ext in ("txt", "md", "markdown", "csv", "tsv", "json", "js", "ts", "py",
                     "c", "cpp", "java", "go", "rs", "html", "htm", "css", "xml",
                     "yaml", "yml", "log", "srt", "vtt"):
            # html 也先当文本；若太脏会再由调用方判断
            r = extract_text_file(path, outdir)
        elif ext in ("mht", "mhtml"):
            r = extract_mht(path, outdir)
        else:
            # doc / rtf / odt / 其他 Office 格式：走 Word COM
            r = extract_word_com(path, outdir)

        text_path = os.path.join(outdir, "text.txt")
        with open(text_path, "w", encoding="utf-8") as f:
            f.write(r.get("text", ""))
        result = {
            "ok": True,
            "kind": r.get("kind", ext),
            "textChars": len(r.get("text", "")),
            "images": r.get("images", 0),
            "pages": r.get("pages"),
        }
        out_json(outdir, result)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as e:
        result = {"ok": False, "error": str(e), "trace": traceback.format_exc()[-800:]}
        out_json(outdir, result)
        print(json.dumps(result, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
