// Formal headers and values as returned by the synthetic AutoDL table.
export function instanceRow(fields) {
  const cells = Object.entries(fields).map(([header, text]) => ({ header, text }));
  return { text: cells.map(cell => cell.text).join('\n'), cells };
}
