#!/usr/bin/env python3
"""final.md → 微信公众号可粘贴 HTML（全内联样式）。

用法:
    python3 md2wx.py final.md -o final.wx.html [--embed-images]

- 微信编辑器只认 inline style，本脚本所有样式内联。
- --embed-images 把本地图片以 base64 内嵌：本地预览所见即所得；
  粘贴进公众号编辑器时若图片未被自动转存，按 shots/captions.md 手动上传替换。
- 文首 H1 用作页面标题，公众号标题单独填写。
"""
import argparse
import base64
import html
import mimetypes
import re
from pathlib import Path

S = {
    "wrap": "font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue','PingFang SC',"
            "'Hiragino Sans GB',sans-serif;font-size:15px;color:#333;line-height:1.8;"
            "letter-spacing:0.6px;padding:0 8px;",
    "p": "margin:22px 0;text-align:justify;",
    "num": "display:block;font-size:14px;color:#999;letter-spacing:6px;",
    "htitle": "display:block;font-size:18px;font-weight:700;color:#222;margin-top:6px;",
    "hbar": "display:block;width:36px;height:3px;background:#4f7df0;margin:12px auto 0;",
    "header": "margin:44px 0 26px;text-align:center;",
    "img": "max-width:100%;border-radius:4px;display:block;margin:0 auto;",
    "cap": "font-size:12px;color:#999;text-align:center;margin:8px 0 26px;line-height:1.6;",
    "divider": "text-align:center;color:#bbb;letter-spacing:8px;margin:40px 0;",
    "links_h": "font-size:14px;font-weight:700;color:#555;margin:30px 0 10px;",
    "link_p": "font-size:13px;color:#777;line-height:1.9;word-break:break-all;margin:6px 0;",
    "bold": "font-weight:700;color:#000;",
    "code": "font-family:'SFMono-Regular',Menlo,Consolas,monospace;font-size:13px;"
            "background:#f2f3f5;color:#c0341d;padding:1px 5px;border-radius:3px;",
    "quote": "background:#f7f8fa;border-left:3px solid #4f7df0;padding:12px 16px;"
             "margin:22px 0;color:#555;font-size:14px;line-height:1.8;text-align:justify;",
    "li": "margin:12px 0;padding-left:1.1em;text-indent:-1.1em;text-align:justify;",
    "pre": "background:#f2f3f5;border-radius:6px;padding:14px 16px;margin:22px 0;"
           "font-family:'SFMono-Regular',Menlo,Consolas,monospace;font-size:13px;"
           "line-height:1.7;color:#333;white-space:pre-wrap;word-break:break-all;"
           "overflow-x:auto;display:block;",
    "table_wrap": "overflow-x:auto;margin:22px 0;-webkit-overflow-scrolling:touch;",
    "table": "width:100%;border-collapse:collapse;font-size:13px;",
    "th": "border:1px solid #e0e0e0;background:#f6f6f6;padding:8px 10px;"
          "text-align:left;font-weight:700;white-space:nowrap;",
    "td": "border:1px solid #e0e0e0;padding:8px 10px;text-align:left;",
}


def leaf(text_html: str) -> str:
    """微信编辑器要求文字节点包 <span leaf>，否则粘贴后样式丢失。"""
    return f'<span leaf="">{text_html}</span>'


def inline(text: str) -> str:
    """行内 Markdown：先转义，再解析 `code`、**bold**、[label](url)。"""
    t = html.escape(text)
    t = re.sub(r"`([^`]+)`",
               lambda m: f'<code style="{S["code"]}">{m.group(1)}</code>', t)
    t = re.sub(r"\*\*(.+?)\*\*",
               lambda m: f'<strong style="{S["bold"]}">{m.group(1)}</strong>', t)
    t = re.sub(r"__(.+?)__",
               lambda m: f'<strong style="{S["bold"]}">{m.group(1)}</strong>', t)
    t = re.sub(r"\[([^\]]+)\]\((https?://[^)\s]+)\)",
               lambda m: f'<a href="{m.group(2)}" style="color:#4f7df0;">{m.group(1)}</a>', t)
    return t


def img_src(path: str, base: Path, embed: bool) -> str:
    if path.startswith("data:"):  # 已内嵌的 base64 图，原样放行
        return path
    p = (base / path).resolve()
    if embed and p.exists():
        mime = mimetypes.guess_type(str(p))[0] or "image/png"
        data = base64.b64encode(p.read_bytes()).decode()
        return f"data:{mime};base64,{data}"
    return path


def blocks(text: str):
    """按空行切块，返回每块的行列表。"""
    for chunk in re.split(r"\n\s*\n", text):
        lines = [line.lstrip() for line in chunk.splitlines() if line.strip()]
        if lines:
            yield lines


def prose_html(lines: list) -> str:
    """合并正文软换行，保留 Markdown 显式换行。"""
    segments = re.split(r"(?: {2,}|\\)\n", "\n".join(lines))
    cjk = r"[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]"
    parts = []
    for segment in segments:
        text = re.sub(rf"(?<={cjk}) *\n| *\n(?={cjk})", "", segment)
        parts.append(inline(re.sub(r" *\n", " ", text).strip()))
    return "<br>".join(parts)


def convert(md: str, base: Path, embed: bool) -> str:
    out = []
    section_no = 0
    title = ""
    in_links = False

    # 栅栏代码块（```）整体保护成占位符，避免内部空行被 blocks() 按段落切碎
    code_blocks = []

    def _stash(m):
        code_blocks.append(m.group(1).rstrip("\n"))
        return f"\x00CODEBLOCK{len(code_blocks) - 1}\x00"

    md = re.sub(r"```[^\n]*\n(.*?)```", _stash, md, flags=re.S)

    md = re.sub(r"(?m)^(#{2,6} [^\n]+)$", r"\n\g<1>\n", md)

    for raw_lines in blocks(md):
        lines = [line.rstrip() for line in raw_lines]
        first = lines[0]
        # 代码块占位符 → <pre><code>
        m_code = re.match(r"^\x00CODEBLOCK(\d+)\x00$", first)
        if m_code:
            code = code_blocks[int(m_code.group(1))]
            out.append(f'<pre style="{S["pre"]}">{leaf(html.escape(code))}</pre>')
            continue
        # 公众号标题单独填写，正文从导语开始。
        if first.startswith("# "):
            title = first[2:].strip()
            lines = lines[1:]
            raw_lines = raw_lines[1:]
            if not lines:
                continue
            first = lines[0]
        # 图片
        m = re.match(r"^!\[(.*)\]\((.+)\)$", first)
        if m:
            cap, path = m.group(1), m.group(2)
            src = img_src(path, base, embed)
            out.append(f'<img src="{html.escape(src)}" style="{S["img"]}" '
                       f'data-file="{html.escape(path)}">')
            if cap:
                out.append(f'<p style="{S["cap"]}">{leaf(inline(cap))}</p>')
            continue
        # markdown 表格：第二行是分隔行（|---|---|），第一行是表头
        if (len(lines) >= 2 and first.startswith("|") and first.endswith("|")
                and re.match(r"^\|[\s:|-]+\|$", lines[1])):
            header_cells = [c.strip() for c in first.strip("|").split("|")]
            ths = "".join(f'<th style="{S["th"]}">{leaf(inline(c))}</th>' for c in header_cells)
            trs = [f"<tr>{ths}</tr>"]
            for rl in lines[2:]:
                cells = [c.strip() for c in rl.strip("|").split("|")]
                tds = "".join(f'<td style="{S["td"]}">{leaf(inline(c))}</td>' for c in cells)
                trs.append(f"<tr>{tds}</tr>")
            table_html = f'<table style="{S["table"]}">{"".join(trs)}</table>'
            out.append(f'<section style="{S["table_wrap"]}">{table_html}</section>')
            continue
        heading = re.fullmatch(r"(#{2,6})\s+(.+)", first)
        if heading:
            if len(heading[1]) == 2:
                section_no += 1
                lines = [f"{section_no:02d}", heading[2]]
                first = lines[0]
            else:
                out.append(f'<p style="{S["htitle"]}">{leaf(inline(heading[2]))}</p>')
                continue
        # 编号小节头：两行块，首行是两位数字
        if len(lines) == 2 and re.match(r"^\d{2}$", first):
            out.append(
                f'<section style="{S["header"]}">'
                f'<span style="{S["num"]}">{leaf(first)}</span>'
                f'<span style="{S["htitle"]}">{leaf(inline(lines[1]))}</span>'
                f'<span style="{S["hbar"]}"></span></section>')
            continue
        # 分隔符
        if first.startswith("◇"):
            out.append(f'<p style="{S["divider"]}">{leaf("◇ ◆ ◇")}</p>')
            in_links = False
            continue
        # 相关链接区
        if first.startswith("相关链接"):
            in_links = True
            out.append(f'<p style="{S["links_h"]}">{leaf("相关链接")}</p>')
            lines = lines[1:]
        if in_links:
            for l in lines:
                l = re.sub(r"^[•\-]\s*", "", l)
                out.append(f'<p style="{S["link_p"]}">{leaf("• " + html.escape(l))}</p>')
            continue
        paragraph = []
        for line in raw_lines:
            is_quote = line.startswith(">")
            bullet = re.match(r"^(?:[-*·]|[0-9]+[.)])\s+", line)
            if not (is_quote or bullet):
                paragraph.append(line)
                continue
            if paragraph:
                out.append(f'<p style="{S["p"]}">{leaf(prose_html(paragraph))}</p>')
                paragraph.clear()
            if is_quote:
                q = re.sub(r"^>\s?", "", line.rstrip())
                out.append(f'<section style="{S["quote"]}">{leaf(inline(q))}</section>')
            else:
                item = line[bullet.end():].rstrip()
                out.append(f'<p style="{S["li"]}">{leaf((bullet[0].strip() if bullet[0][0].isdigit() else "·") + " " + inline(item))}</p>')
        if paragraph:
            out.append(f'<p style="{S["p"]}">{leaf(prose_html(paragraph))}</p>')
    body = "\n".join(out)
    return (f'<!doctype html><meta charset="utf-8"><title>{html.escape(title)}</title>'
            f'<body style="margin:0;background:#fff;">'
            f'<section style="max-width:578px;margin:0 auto;{S["wrap"]}">\n'
            f"{body}\n</section></body>")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("-o", "--output", default=None)
    ap.add_argument("--embed-images", action="store_true")
    a = ap.parse_args()
    src = Path(a.input)
    dst = Path(a.output) if a.output else src.with_suffix(".wx.html")
    dst.write_text(convert(src.read_text(encoding="utf-8"), src.parent,
                           a.embed_images), encoding="utf-8")
    print(f"written: {dst}")


if __name__ == "__main__":
    main()
