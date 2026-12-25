#!/usr/bin/env python3
import json
import re
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

NS = {
    "main": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
    "rel": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "pkg": "http://schemas.openxmlformats.org/package/2006/relationships",
}


def column_name(index):
    value = ""
    index += 1
    while index:
        index, remainder = divmod(index - 1, 26)
        value = chr(65 + remainder) + value
    return value


def json_print(value):
    sys.stdout.write(json.dumps(value, ensure_ascii=False))


def pdf_extract(path):
    try:
        from pypdf import PdfReader
    except Exception as error:
        raise RuntimeError("pypdf is not available: " + str(error))
    reader = PdfReader(path)
    pages = []
    for page in reader.pages:
        pages.append(page.extract_text() or "")
    json_print({"pages": len(pages), "text": "\n".join(pages)})


def read_shared_strings(archive):
    try:
        root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
    except KeyError:
        return []
    values = []
    for item in root.findall("main:si", NS):
        values.append("".join(node.text or "" for node in item.findall(".//main:t", NS)))
    return values


def read_sheet(archive, name, shared):
    root = ET.fromstring(archive.read(name))
    rows = []
    for row in root.findall(".//main:sheetData/main:row", NS):
        values = []
        for cell in row.findall("main:c", NS):
            ref = cell.attrib.get("r", "")
            match = re.match(r"([A-Z]+)", ref)
            if match:
                index = 0
                for char in match.group(1):
                    index = index * 26 + ord(char) - 64
                while len(values) < index - 1:
                    values.append(None)
            kind = cell.attrib.get("t")
            value_node = cell.find("main:v", NS)
            inline_node = cell.find("main:is", NS)
            if kind == "inlineStr" and inline_node is not None:
                value = "".join(node.text or "" for node in inline_node.findall(".//main:t", NS))
            elif value_node is None:
                value = None
            elif kind == "s":
                value = shared[int(value_node.text or "0")]
            elif kind == "b":
                value = value_node.text == "1"
            else:
                raw = value_node.text or ""
                try:
                    value = float(raw) if "." in raw or "e" in raw.lower() else int(raw)
                except ValueError:
                    value = raw
            values.append(value)
        rows.append(values)
    return rows


def xlsx_extract(path):
    with zipfile.ZipFile(path) as archive:
        workbook = ET.fromstring(archive.read("xl/workbook.xml"))
        rels = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        relmap = {
            item.attrib.get("Id"): item.attrib.get("Target")
            for item in rels.findall("pkg:Relationship", NS)
        }
        shared = read_shared_strings(archive)
        sheets = []
        for sheet in workbook.findall("main:sheets/main:sheet", NS):
            name = sheet.attrib.get("name", "Sheet1")
            rel_id = sheet.attrib.get("{%s}id" % NS["rel"])
            target = relmap.get(rel_id, "worksheets/sheet1.xml")
            target = target.lstrip("/")
            if not target.startswith("xl/"):
                target = "xl/" + target
            sheets.append({"name": name, "rows": read_sheet(archive, target, shared)})
    json_print({"sheetName": sheets[0]["name"] if sheets else "Sheet1", "sheets": sheets,
                "rows": sheets[0]["rows"] if sheets else []})


def content_types():
    return """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"""


def root_rels():
    return """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"""


def workbook_xml(sheet_name):
    return f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="{escape(sheet_name)}" sheetId="1" r:id="rId1"/></sheets>
</workbook>"""


def workbook_rels():
    return """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>"""


def cell_xml(row_index, column_index, value):
    ref = f"{column_name(column_index)}{row_index}"
    if value is None:
        return ""
    if isinstance(value, bool):
        return f'<c r="{ref}" t="b"><v>{1 if value else 0}</v></c>'
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return f'<c r="{ref}"><v>{value}</v></c>'
    text = escape(str(value))
    return f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{text}</t></is></c>'


def sheet_xml(rows):
    body = []
    for row_index, row in enumerate(rows, 1):
        cells = "".join(cell_xml(row_index, index, value) for index, value in enumerate(row))
        body.append(f'<row r="{row_index}">{cells}</row>')
    return f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>{''.join(body)}</sheetData>
</worksheet>"""


def xlsx_create(path):
    payload = json.load(sys.stdin)
    rows = payload.get("rows")
    if not isinstance(rows, list) or not rows:
        raise RuntimeError("xlsx create requires a non-empty rows array.")
    if any(not isinstance(row, list) for row in rows):
        raise RuntimeError("Every xlsx row must be an array.")
    sheet_name = str(payload.get("sheetName") or "Sheet1")[:31]
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types())
        archive.writestr("_rels/.rels", root_rels())
        archive.writestr("xl/workbook.xml", workbook_xml(sheet_name))
        archive.writestr("xl/_rels/workbook.xml.rels", workbook_rels())
        archive.writestr("xl/worksheets/sheet1.xml", sheet_xml(rows))
    json_print({"path": str(target), "rows": len(rows), "sheetName": sheet_name})


def main():
    if len(sys.argv) < 3:
        raise RuntimeError("Usage: mac-document-helper.py <pdf-extract|xlsx-extract|xlsx-create> <path>")
    action, path = sys.argv[1], sys.argv[2]
    if action == "pdf-extract":
        pdf_extract(path)
    elif action == "xlsx-extract":
        xlsx_extract(path)
    elif action == "xlsx-create":
        xlsx_create(path)
    else:
        raise RuntimeError("Unsupported document helper action.")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.stderr.write(str(error))
        sys.exit(1)
