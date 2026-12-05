/**
 * CX2 (D77, D79): a cell that a spreadsheet would read as a formula (starts
 * with = + - @, after any leading whitespace, or with tab, CR or LF) gets a
 * leading apostrophe. So does a trigger after a ';' or tab inside the cell,
 * because Excel in ';'-separator locales splits the line there. Then RFC 4180:
 * quote when the cell holds a comma, quote, CR or LF or has edge spaces,
 * doubling inner quotes.
 */
export function csvCell(value: string | null): string {
  let cell = value ?? '';
  if (/^\s*[=+\-@]/.test(cell) || /^[\t\r\n]/.test(cell)) cell = `'${cell}`;
  cell = cell.replace(/([;\t])(\s*)([=+\-@])/g, "$1$2'$3");
  if (/[",\r\n]/.test(cell) || /^\s|\s$/.test(cell)) cell = `"${cell.replace(/"/g, '""')}"`;
  return cell;
}

/** One CSV record ending in CRLF (RFC 4180). */
export function csvLine(cells: (string | null)[]): string {
  return `${cells.map(csvCell).join(',')}\r\n`;
}
