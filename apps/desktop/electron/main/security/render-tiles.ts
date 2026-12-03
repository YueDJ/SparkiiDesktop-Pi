/**
 * 分片计划 — 把"要出多大一张图"和"一屏只能画多大"变成一组滚动偏移。
 *
 * 抽成纯函数是为了能被单测：真实的 `capturePage` 只能在 Electron 里跑，但
 * "2040px 宽的目标在 1920px 宽的窗口里要拍几片、每片拍哪里、拼出来是不是
 * 一张不重不漏的整图"是纯算术，不该只靠真机试。
 *
 * 横向分片和竖向分片是同一条逻辑的两个轴：目标比一屏大就按一屏一格走，
 * 最后一格用 `box - tile` 夹住（滚动极限），所以相邻两片会重叠一点点，
 * 不会出现一条没画到的缝。
 */
export interface TilePlan {
  /** 目标像素框（= round(width × scale)，必须精确）。 */
  boxWidth: number;
  boxHeight: number;
  /** 一屏能拍的像素框（窗口实际内容尺寸）。 */
  tileWidth: number;
  tileHeight: number;
  tiles: Tile[];
}

export interface Tile {
  /** 这一片要滚动到的位置（device px，CSS zoom 下滚动量就是 device px）。 */
  scrollX: number;
  scrollY: number;
  /** 这一片最多能拍多宽/多高；离边缘时由调用方按实际落点再夹一次。 */
  width: number;
  height: number;
}

const clampInt = (value: number, min: number): number =>
  Number.isFinite(value) ? Math.max(min, Math.round(value)) : min;

export function planTiles(input: {
  boxWidth: number;
  boxHeight: number;
  tileWidth: number;
  tileHeight: number;
}): TilePlan {
  const boxWidth = clampInt(input.boxWidth, 1);
  const boxHeight = clampInt(input.boxHeight, 1);
  const tileWidth = clampInt(input.tileWidth, 1);
  const tileHeight = clampInt(input.tileHeight, 1);
  const maxScrollX = Math.max(0, boxWidth - tileWidth);
  const maxScrollY = Math.max(0, boxHeight - tileHeight);
  const columns = Math.ceil(boxWidth / tileWidth);
  const rows = Math.ceil(boxHeight / tileHeight);
  // 每个轴多留一片余量：舍入不会把最后一条边漏掉。
  const limit = (columns + 2) * (rows + 2);
  const tiles: Tile[] = [];
  for (let row = 0; row * tileHeight < boxHeight && tiles.length < limit; row += 1) {
    for (let column = 0; column * tileWidth < boxWidth && tiles.length < limit; column += 1) {
      tiles.push({
        scrollX: Math.min(column * tileWidth, maxScrollX),
        scrollY: Math.min(row * tileHeight, maxScrollY),
        width: tileWidth,
        height: tileHeight,
      });
    }
  }
  return { boxWidth, boxHeight, tileWidth, tileHeight, tiles };
}

/** 一片在画布上的实际落点与尺寸（落点由滚动回读得出，可能被页面夹住）。 */
export function tilePlacement(
  plan: Pick<TilePlan, 'boxWidth' | 'boxHeight' | 'tileWidth' | 'tileHeight'>,
  landed: { x: number; y: number },
): { x: number; y: number; width: number; height: number } {
  // 页面最多只能滚到 `box - tile`（再往后滚不动），回读值不可能比这更远；
  // 夹到 box-1 会让边角出现一条 1px 的重复片，所以按滚动极限夹。
  const maxX = Math.max(0, plan.boxWidth - plan.tileWidth);
  const maxY = Math.max(0, plan.boxHeight - plan.tileHeight);
  const x = Math.max(0, Math.min(maxX, Math.round(Number(landed.x) || 0)));
  const y = Math.max(0, Math.min(maxY, Math.round(Number(landed.y) || 0)));
  return {
    x,
    y,
    width: Math.min(plan.tileWidth, plan.boxWidth - x),
    height: Math.min(plan.tileHeight, plan.boxHeight - y),
  };
}
