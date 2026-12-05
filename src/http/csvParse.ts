/**
 * CI2: RFC 4180 parsing. Fields are separated by commas; records by CRLF, LF
 * or CR. A quoted field may hold commas, line breaks and doubled quotes.
 * Returns null only for an unclosed quote, which leaves record boundaries
 * unknown. Text after a closing quote is kept as literal text and the record's
 * index is put in `malformed`, so the caller can reject just that row (D90).
 * A trailing line break does not start another record.
 */
export function parseCsv(text: string): { records: string[][]; malformed: Set<number> } | null {
  const records: string[][] = [];
  const malformed = new Set<number>();
  let record: string[] = [];
  let field = '';
  let i = 0;
  let atFieldStart = true;
  const endField = () => {
    record.push(field);
    field = '';
    atFieldStart = true;
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
  };
  while (i < text.length) {
    const ch = text[i] as string;
    if (atFieldStart && ch === '"') {
      const close = readQuoted(text, i + 1);
      if (close === null) return null;
      field = close.value;
      i = close.next;
      const after = text[i];
      if (after !== undefined && after !== ',' && after !== '\n' && after !== '\r') malformed.add(records.length);
      atFieldStart = false;
      continue;
    }
    atFieldStart = false;
    if (ch === ',') endField();
    else if (ch === '\n' || ch === '\r') {
      endRecord();
      if (ch === '\r' && text[i + 1] === '\n') i++;
    } else field += ch;
    i++;
  }
  if (!atFieldStart || record.length > 0) endRecord();
  return { records, malformed };
}

/** From just after an opening quote: the unescaped value and the index after the closing quote. */
function readQuoted(text: string, start: number): { value: string; next: number } | null {
  let value = '';
  let i = start;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') {
      if (text[i + 1] === '"') {
        value += '"';
        i += 2;
        continue;
      }
      return { value, next: i + 1 };
    }
    value += ch;
    i++;
  }
  return null;
}
