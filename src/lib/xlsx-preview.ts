// Minimal .xlsx reader for previews: unzips with the browser's DecompressionStream and
// reads the first worksheet's cells (shared and inline strings, numbers, booleans).
// Enough to show a table; formatting, formulas and dates are not interpreted.

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  offset: number;
}

function readEntries(buf: Uint8Array): ZipEntry[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // End of central directory: scan back from the end for its signature.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a zip file");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out: ZipEntry[] = [];
  const dec = new TextDecoder();
  for (let n = 0; n < count && dv.getUint32(p, true) === 0x02014b50; n++) {
    const method = dv.getUint16(p + 10, true);
    const compressedSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const offset = dv.getUint32(p + 42, true);
    out.push({ name: dec.decode(buf.subarray(p + 46, p + 46 + nameLen)), method, compressedSize, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function readEntry(buf: Uint8Array, e: ZipEntry): Promise<string> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const start = e.offset + 30 + dv.getUint16(e.offset + 26, true) + dv.getUint16(e.offset + 28, true);
  const data = buf.slice(start, start + e.compressedSize);
  if (e.method === 0) return new TextDecoder().decode(data);
  if (e.method !== 8) throw new Error("Unsupported compression");
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Response(stream).text();
}

const colIndex = (ref: string) => {
  const letters = ref.match(/^[A-Z]+/)?.[0] ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

/** First rows of the first worksheet, as text. */
export async function xlsxPreview(bytes: Uint8Array, maxRows = 9): Promise<{ sheet: string; rows: string[][] }> {
  const entries = readEntries(bytes);
  const find = (name: string) => entries.find((e) => e.name === name);
  const xml = (s: string) => new DOMParser().parseFromString(s, "application/xml");

  const shared: string[] = [];
  const sst = find("xl/sharedStrings.xml");
  if (sst) for (const si of Array.from(xml(await readEntry(bytes, sst)).getElementsByTagName("si"))) shared.push(Array.from(si.getElementsByTagName("t")).map((t) => t.textContent ?? "").join(""));

  let sheetName = "Sheet1";
  const wb = find("xl/workbook.xml");
  if (wb) sheetName = xml(await readEntry(bytes, wb)).getElementsByTagName("sheet")[0]?.getAttribute("name") ?? sheetName;

  const sheet = find("xl/worksheets/sheet1.xml") ?? entries.filter((e) => /^xl\/worksheets\/[^/]+\.xml$/.test(e.name)).sort((a, b) => a.name.localeCompare(b.name))[0];
  if (!sheet) return { sheet: sheetName, rows: [] };
  const doc = xml(await readEntry(bytes, sheet));
  const rows: string[][] = [];
  for (const r of Array.from(doc.getElementsByTagName("row")).slice(0, maxRows)) {
    const row: string[] = [];
    for (const c of Array.from(r.getElementsByTagName("c"))) {
      const t = c.getAttribute("t");
      const v = c.getElementsByTagName("v")[0]?.textContent ?? "";
      const text =
        t === "s" ? (shared[Number(v)] ?? "") :
        t === "inlineStr" ? Array.from(c.getElementsByTagName("t")).map((x) => x.textContent ?? "").join("") :
        t === "b" ? (v === "1" ? "TRUE" : "FALSE") : v;
      row[colIndex(c.getAttribute("r") ?? "")] = text;
    }
    rows.push(Array.from(row, (x) => x ?? ""));
  }
  return { sheet: sheetName, rows };
}
