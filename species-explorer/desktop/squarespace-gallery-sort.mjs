import { identifySquarespacePageAsset } from "./squarespace-page-observation.mjs";

/** The native sorter announces its selected and destination rows in the visible dialog. */
export function gallerySortAnnouncement(value) {
  if (value === "") return { kind: "idle" };
  const match = typeof value === "string" && /^Draggable item item-([a-f0-9]{24}) was (moved|dropped) over droppable area item-([a-f0-9]{24})\.?$/u.exec(value);
  return match ? { itemId: match[1], kind: match[2], overId: match[3] } : null;
}

/** A sort step may use another observed CDN size, while the bound CMS row and asset remain exact. */
export function matchesGallerySortRows(rows, items) {
  return Array.isArray(rows) && rows.length === items.length && rows.every((row, index) => {
    if (row?.cmsItemId !== items[index].cmsItemId) return false;
    const media = identifySquarespacePageAsset(row.source);
    return media.status === "observed" && media.identity.assetId === items[index].assetId;
  });
}

/** Follow the native grid by visible positions. The caller must check each announced destination. */
export function gallerySortKeyPath(rows, from, to) {
  if (from <= to || from >= rows.length || to < 0) return null;
  const bands = [], position = [];
  for (const [index, row] of rows.entries()) {
    const { x, y } = row;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    let band = bands.at(-1);
    if (!band || y - band.y > 2) { band = { y, cells: [] }; bands.push(band); }
    if (Math.abs(y - band.y) > 2 || band.cells.length && x - band.cells.at(-1).x <= 2) return null;
    position.push({ band: bands.length - 1, column: band.cells.length });
    band.cells.push({ x, id: rows[index].cmsItemId });
  }
  const [first] = bands;
  if (bands.some(({ cells }, index) => cells.length > first.cells.length || index !== bands.length - 1 && cells.length !== first.cells.length
      || cells.some((cell, column) => Math.abs(cell.x - first.cells[column].x) > 2))) return null;
  const destination = position[to], current = { ...position[from] }, keys = [];
  while (current.band > destination.band) {
    current.band--;
    keys.push({ keyCode: "Up", overId: bands[current.band].cells[current.column].id });
  }
  while (current.column !== destination.column) {
    const left = current.column > destination.column;
    current.column += left ? -1 : 1;
    keys.push({ keyCode: left ? "Left" : "Right", overId: bands[current.band].cells[current.column].id });
  }
  return keys;
}
