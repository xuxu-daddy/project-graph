import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

vi.mock("@/core/Project", () => ({
  Project: class Project {},
  service: (id: string) => (target: { id?: string }) => {
    target.id = id;
    return target;
  },
}));
vi.mock("@/core/stage/stageObject/entity/Section", () => ({
  Section: class Section {},
}));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeFile: vi.fn() }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), loading: vi.fn() },
}));
vi.mock("@/utils/sleep", () => ({ sleep: vi.fn(async () => {}) }));

import {
  PDF_BLOCK_GAP_PT,
  PDF_PAGE_HEIGHT_PT,
  PDF_PAGE_MARGIN_PT,
  PDF_PAGE_WIDTH_PT,
  fitBlockToPageSize,
  paginateBlocks,
} from "./StageExportPdf";

const CONTENT_WIDTH_PT = PDF_PAGE_WIDTH_PT - PDF_PAGE_MARGIN_PT * 2;
const CONTENT_HEIGHT_PT = PDF_PAGE_HEIGHT_PT - PDF_PAGE_MARGIN_PT * 2;

describe("fitBlockToPageSize", () => {
  it("小于页面的块不放大、不拉伸", () => {
    expect(fitBlockToPageSize({ widthPt: 400, heightPt: 200 }, CONTENT_WIDTH_PT, CONTENT_HEIGHT_PT)).toEqual({
      widthPt: 400,
      heightPt: 200,
    });
  });

  it("比页面宽的块等比缩小到页宽", () => {
    const fitted = fitBlockToPageSize(
      { widthPt: CONTENT_WIDTH_PT * 2, heightPt: 100 },
      CONTENT_WIDTH_PT,
      CONTENT_HEIGHT_PT,
    );
    expect(fitted.widthPt).toBeCloseTo(CONTENT_WIDTH_PT);
    expect(fitted.heightPt).toBeCloseTo(50);
  });

  it("比一页还大的块整体缩小到恰好放进一页，不切开", () => {
    const fitted = fitBlockToPageSize(
      { widthPt: CONTENT_WIDTH_PT * 3, heightPt: CONTENT_HEIGHT_PT * 2 },
      CONTENT_WIDTH_PT,
      CONTENT_HEIGHT_PT,
    );
    expect(fitted.widthPt).toBeLessThanOrEqual(CONTENT_WIDTH_PT);
    expect(fitted.heightPt).toBeLessThanOrEqual(CONTENT_HEIGHT_PT);
    // 按更紧的那一边缩放：宽是限制因素
    expect(fitted.widthPt).toBeCloseTo(CONTENT_WIDTH_PT);
  });
});

describe("paginateBlocks", () => {
  it("能放下的块留在同一页", () => {
    const pages = paginateBlocks(
      [
        { widthPt: 400, heightPt: 100 },
        { widthPt: 400, heightPt: 100 },
      ],
      CONTENT_WIDTH_PT,
      CONTENT_HEIGHT_PT,
    );
    expect(pages).toEqual([[0, 1]]);
  });

  it("放不下的块整块移到下一页，不拆成两半", () => {
    const tall = { widthPt: 400, heightPt: CONTENT_HEIGHT_PT - 10 };
    const pages = paginateBlocks([tall, { widthPt: 400, heightPt: 100 }], CONTENT_WIDTH_PT, CONTENT_HEIGHT_PT);
    expect(pages).toEqual([[0], [1]]);
  });

  it("超大块独占一页且不拆开，后面的块另起一页", () => {
    const pages = paginateBlocks(
      [
        { widthPt: CONTENT_WIDTH_PT * 3, heightPt: CONTENT_HEIGHT_PT * 2 },
        { widthPt: 400, heightPt: 200 },
      ],
      CONTENT_WIDTH_PT,
      CONTENT_HEIGHT_PT,
    );
    expect(pages).toEqual([[0], [1]]);
  });

  it("空列表不产生空白页", () => {
    expect(paginateBlocks([], CONTENT_WIDTH_PT, CONTENT_HEIGHT_PT)).toEqual([]);
  });

  it("块之间留出间隔才换页", () => {
    const pages = paginateBlocks(
      [
        { widthPt: 400, heightPt: CONTENT_HEIGHT_PT - PDF_BLOCK_GAP_PT - 50 },
        { widthPt: 400, heightPt: 100 },
      ],
      CONTENT_WIDTH_PT,
      CONTENT_HEIGHT_PT,
    );
    expect(pages).toEqual([[0], [1]]);
  });
});

/**
 * 菜单标题取的是 keyBinds 命名空间（global-menu-content.tsx 用
 * useTranslation("keyBinds")），所以导出菜单项的文案必须放在各语言文件
 * 顶层的 keyBinds 块里。en/id/zh_TWC 的导出文案曾被放进无人引用的
 * controlSettingsGroup 块，导致非中文界面菜单直接显示 exportPdfAll 这种 id。
 */
describe("export menu locales", () => {
  const localeFiles = ["en", "id", "zh_TWC", "zh_CN"];

  function loadLocale(name: string): Record<string, any> {
    const url = new URL(`../../../../locales/${name}.yml`, import.meta.url);
    return parseYaml(readFileSync(url, "utf-8")) as Record<string, any>;
  }

  it.each(localeFiles)("exportPdfAll 在 %s 的 keyBinds 命名空间里", (name) => {
    const locale = loadLocale(name);
    expect(typeof locale.keyBinds?.exportPdfAll?.title).toBe("string");
  });

  it.each(["en", "id", "zh_TWC"])("%s 的 controlSettingsGroup 里没有导出菜单项", (name) => {
    const locale = loadLocale(name);
    const group = locale.controlSettingsGroup ?? {};
    for (const id of ["exportPdfAll", "exportSvgAll", "exportSvgSelected", "exportPngLegacy"]) {
      expect(group[id]).toBeUndefined();
    }
  });
});
