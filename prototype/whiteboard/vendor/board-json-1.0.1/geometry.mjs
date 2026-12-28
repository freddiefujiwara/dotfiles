/** The authored coordinate system is independent of the display orientation. */
export function boardDimensions(board = {}) {
  const orientation = board.orientation;
  if (orientation === undefined || orientation === 'landscape') return {width: 1200, height: 675};
  if (orientation === 'portrait') return {width: 675, height: 1200};
  throw new TypeError('Invalid board orientation');
}

export function fitViewport(width, height, dimensions) {
  if (![width, height, dimensions.width, dimensions.height].every(n => Number.isFinite(n) && n > 0)) {
    throw new RangeError('Viewport and board dimensions must be positive finite numbers');
  }
  const scale = Math.min(width / dimensions.width, height / dimensions.height);
  return {scale, left: (width - dimensions.width * scale) / 2, top: (height - dimensions.height * scale) / 2};
}
