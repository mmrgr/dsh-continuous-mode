export function parseOrders(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const rows = [];
  const errors = [];
  const seen = new Set();

  // The first physical line is the header.
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    const columns = lines[i].split('\t');
    const id = (columns[0] ?? '').trim();
    const quantity = (columns[1] ?? '').trim();
    const line = i + 1;

    if (!id) {
      errors.push({ line, code: 'ID' });
      continue;
    }
    if (columns.length !== 2 || !/^\d+$/.test(quantity)) {
      errors.push({ line, code: 'QTY' });
      continue;
    }
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 900) {
      errors.push({ line, code: 'QTY' });
      continue;
    }
    if (seen.has(id)) {
      errors.push({ line, code: 'DUP' });
      continue;
    }
    seen.add(id);
    rows.push({ id, qty });
  }

  return { rows, errors };
}
