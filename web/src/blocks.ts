/** Just the parts of a saved block needed to find drawings in it. */
type BlockLike = { id: string; type: string; props?: unknown; children?: unknown[] };

/** Ids of the drawings in these blocks (nested blocks included). */
export function drawingIds(blocks: readonly unknown[], out: string[] = []) {
  for (const raw of blocks) {
    const b = raw as BlockLike;
    if (b.type === 'drawing') out.push((b.props as { drawingId?: string } | undefined)?.drawingId || b.id);
    if (b.children?.length) drawingIds(b.children, out);
  }
  return out;
}
