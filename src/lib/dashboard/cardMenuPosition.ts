export interface MenuRect {
  top: number;
  bottom: number;
  right: number;
  left: number;
}

export interface MenuViewport {
  width: number;
  height: number;
}

export interface CardMenuPosition {
  left: number;
  top?: number;
  bottom?: number;
  openUp: boolean;
}

/**
 * Compute viewport-clamped fixed positioning for a right-aligned card context menu.
 * Uses CSS `bottom` when flipping upward so expanding inline sections grow upward
 * without overflowing the bottom edge of the viewport.
 */
export function computeCardMenuPosition(
  triggerRect: MenuRect,
  viewport: MenuViewport,
  menuWidth = 288,
  estimatedHeight = 320,
  margin = 8,
  gap = 6
): CardMenuPosition {
  const left = Math.max(
    margin,
    Math.min(triggerRect.right - menuWidth, viewport.width - menuWidth - margin)
  );
  const spaceBelow = viewport.height - triggerRect.bottom;
  const spaceAbove = triggerRect.top;
  const openUp = spaceBelow < estimatedHeight + gap + margin && spaceAbove > spaceBelow;

  if (openUp) {
    return {
      left,
      bottom: Math.max(margin, viewport.height - triggerRect.top + gap),
      openUp: true,
    };
  }

  return {
    left,
    top: Math.max(margin, triggerRect.bottom + gap),
    openUp: false,
  };
}
