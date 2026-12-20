/** Dest Y is PDF user space (origin bottom-left). Larger Y is higher on the page. */
const SAME_PAGE_Y_SLOP = 8;

function destTypeName(type) {
  if (type == null) return "";
  if (typeof type === "string") return type;
  return type.name || "";
}

export function destPdfY(explicit) {
  if (!Array.isArray(explicit)) return NaN;
  const type = destTypeName(explicit[1]);
  let y;
  if (type === "XYZ") y = explicit[3];
  else if (type === "FitH" || type === "FitBH") y = explicit[2];
  else return NaN;
  if (y == null || y === "") return NaN;
  const n = Number(y);
  return Number.isFinite(n) ? n : NaN;
}

function destOrder(a, b) {
  if (a.page !== b.page) return a.page - b.page;
  const aHasY = Number.isFinite(a.pdfY);
  const bHasY = Number.isFinite(b.pdfY);
  if (aHasY && bHasY && a.pdfY !== b.pdfY) return b.pdfY - a.pdfY;
  return a.index - b.index;
}

// Resolve and sort destinations once per mounted outline, not once per scroll.
export function createOutlineLookup(entries) {
  const ranked = entries
    .map((entry, index) => ({
      entry,
      index,
      page: Number(entry.page),
      pdfY: Number(entry.pdfY),
    }))
    .filter((row) => Number.isFinite(row.page) && row.page > 0)
    .sort(destOrder);

  return view => {
    const page = Number(view?.page);
    if (!Number.isFinite(page) || page < 1) return null;
    let lo = 0, hi = ranked.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ranked[mid].page < page) lo = mid + 1;
      else hi = mid;
    }
    if (ranked[lo]?.page !== page) return ranked[lo - 1]?.entry ?? null;

    // Without a Y destination, prefer the first heading on the page.
    let active = ranked[lo].entry;
    const pdfY = Number(view.pdfY);
    if (Number.isFinite(pdfY)) {
      for (let i = lo; ranked[i]?.page === page; i++) {
        if (ranked[i].pdfY >= pdfY - SAME_PAGE_Y_SLOP) active = ranked[i].entry;
      }
    }
    return active;
  };
}

export function pickOutlineActive(entries, view) {
  return entries?.length ? createOutlineLookup(entries)(view) : null;
}
