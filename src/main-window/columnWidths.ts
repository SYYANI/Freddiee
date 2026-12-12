/** Clamp displayed widths only. A wider window restores the user's preferred split. */
export function columnWidths(width: number, left: number, right: number, sidebarOpen: boolean, inspectorOpen: boolean) {
  // Window zoom can reduce the CSS viewport below Electron's native minimum.
  const available = Math.max(520, width - 520)
  const sidebar = Math.min(left, available - (inspectorOpen ? 280 : 0))
  const inspector = Math.min(right, available - (sidebarOpen ? sidebar : 0))
  return { sidebar, inspector }
}
