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
// StageExportPdf 引用 Settings（框选模式开关）与对话框，
// 但这两个模块会在模块顶层碰 window，单元测试跑在 node 环境里加载不了，
// 这里只给纯函数与文案测试够用的最小替身。
vi.mock("@/core/service/Settings", () => ({
  Settings: { mouseLeftMode: "selectAndMove" },
  PDF_REGION_PICK_MOUSE_MODE: "exportPdfRegion",
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("@/core/stage/stageObject/entity/Section", () => ({
  Section: class Section {},
}));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeFile: vi.fn(), exists: vi.fn(async () => false) }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), loading: vi.fn() },
}));
vi.mock("@/utils/sleep", () => ({ sleep: vi.fn(async () => {}) }));

import {
  PDF_BLOCK_GAP_PT,
  PDF_MIN_REGION_SIZE,
  PDF_PAGE_HEIGHT_PT,
  PDF_PAGE_MARGIN_PT,
  PDF_PAGE_WIDTH_PT,
  expandRectForRender,
  fitBlockToFillPageSize,
  fitBlockToPageSize,
  hasContentInRegion,
  isValidRegionRect,
  paginateBlocks,
  sanitizePdfFileName,
} from "./StageExportPdf";
import { Vector } from "@graphif/data-structures";
import { Rectangle } from "@graphif/shapes";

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

describe("fitBlockToFillPageSize", () => {
  it("小框放大填满一页", () => {
    const fitted = fitBlockToFillPageSize({ widthPt: 200, heightPt: 100 }, CONTENT_WIDTH_PT, CONTENT_HEIGHT_PT);
    expect(fitted.widthPt).toBeCloseTo(CONTENT_WIDTH_PT);
    expect(fitted.heightPt).toBeCloseTo(CONTENT_WIDTH_PT / 2);
  });

  it("大框整体缩小进一页，不拆开", () => {
    const fitted = fitBlockToFillPageSize(
      { widthPt: CONTENT_WIDTH_PT * 2, heightPt: CONTENT_HEIGHT_PT * 2 },
      CONTENT_WIDTH_PT,
      CONTENT_HEIGHT_PT,
    );
    expect(fitted.widthPt).toBeLessThanOrEqual(CONTENT_WIDTH_PT);
    expect(fitted.heightPt).toBeLessThanOrEqual(CONTENT_HEIGHT_PT);
  });
});

describe("sanitizePdfFileName", () => {
  it("去掉路径非法字符", () => {
    expect(sanitizePdfFileName("费马/定理:核心")).toBe("费马 定理 核心");
  });

  it("空标题用兜底名", () => {
    expect(sanitizePdfFileName("  ")).toBe("未命名分组");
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
 * 框选区域导出：矩形原样导出、过小取消、空区域警告、单页适配。
 *
 * 严格按矩形导出：渲染时不外扩留白（margin 传 0），框线处的内容直接截断；
 * 宽或高小于 PDF_MIN_REGION_SIZE 的矩形视为误操作，直接取消不导出；
 * 框里没有任何实体时只警告，不弹保存框、不建文件。
 */
describe("region export", () => {
  const rect = (x: number, y: number, w: number, h: number) => new Rectangle(new Vector(x, y), new Vector(w, h));

  describe("isValidRegionRect", () => {
    it("宽高都够的矩形可以导出", () => {
      expect(isValidRegionRect(rect(0, 0, 100, 80))).toBe(true);
    });

    it(`宽小于 ${PDF_MIN_REGION_SIZE} 的矩形视为误操作`, () => {
      expect(isValidRegionRect(rect(0, 0, PDF_MIN_REGION_SIZE - 1, 100))).toBe(false);
    });

    it(`高小于 ${PDF_MIN_REGION_SIZE} 的矩形视为误操作`, () => {
      expect(isValidRegionRect(rect(0, 0, 100, PDF_MIN_REGION_SIZE - 1))).toBe(false);
    });

    it("边长刚好等于最小值的矩形可以导出", () => {
      expect(isValidRegionRect(rect(0, 0, PDF_MIN_REGION_SIZE, PDF_MIN_REGION_SIZE))).toBe(true);
    });

    it("随手一点出来的零尺寸矩形不能导出", () => {
      expect(isValidRegionRect(rect(10, 10, 0, 0))).toBe(false);
    });
  });

  describe("expandRectForRender", () => {
    it("margin 为 0 时原样返回矩形，不扩边", () => {
      const source = rect(10, 20, 300, 200);
      const expanded = expandRectForRender(source, 0);
      expect(expanded.left).toBe(10);
      expect(expanded.top).toBe(20);
      expect(expanded.width).toBe(300);
      expect(expanded.height).toBe(200);
    });

    it("margin 为 40 时每边外扩 40（全部导出的留白）", () => {
      const expanded = expandRectForRender(rect(10, 20, 300, 200), 40);
      expect(expanded.left).toBe(-30);
      expect(expanded.top).toBe(-20);
      expect(expanded.width).toBe(380);
      expect(expanded.height).toBe(280);
    });
  });

  describe("hasContentInRegion", () => {
    // 用真实矩形的碰撞逻辑做判交替身：碰撞箱碰到框选矩形就算有内容。
    const fakeObject = (x: number, y: number, w: number, h: number) => {
      const box = rect(x, y, w, h);
      return { collisionBox: { isIntersectsWithRectangle: (r: Rectangle) => box.isCollideWith(r) } };
    };
    const region = rect(100, 100, 200, 200);

    it("框里有实体时返回 true", () => {
      expect(hasContentInRegion(region, [fakeObject(150, 150, 50, 50)])).toBe(true);
    });

    it("实体只碰到框边也算有内容", () => {
      expect(hasContentInRegion(region, [fakeObject(280, 280, 50, 50)])).toBe(true);
    });

    it("框里没有任何实体时返回 false", () => {
      expect(hasContentInRegion(region, [fakeObject(0, 0, 50, 50), fakeObject(500, 500, 50, 50)])).toBe(false);
    });

    it("空舞台返回 false", () => {
      expect(hasContentInRegion(region, [])).toBe(false);
    });
  });

  describe("region pagination", () => {
    it("区域块独占一页：再大也整体缩放进一页，不拆开", () => {
      const pages = paginateBlocks(
        [{ widthPt: CONTENT_WIDTH_PT * 2, heightPt: CONTENT_HEIGHT_PT * 2 }],
        CONTENT_WIDTH_PT,
        CONTENT_HEIGHT_PT,
      );
      expect(pages).toEqual([[0]]);
    });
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

  it.each(localeFiles)("exportPdfBySection 在 %s 的 keyBinds 命名空间里", (name) => {
    const locale = loadLocale(name);
    expect(typeof locale.keyBinds?.exportPdfBySection?.title).toBe("string");
    expect(typeof locale.keyBinds?.exportPdfBySection?.description).toBe("string");
  });

  it.each(localeFiles)("exportPdfRegion 在 %s 的 keyBinds 命名空间里", (name) => {
    const locale = loadLocale(name);
    expect(typeof locale.keyBinds?.exportPdfRegion?.title).toBe("string");
    expect(typeof locale.keyBinds?.exportPdfRegion?.description).toBe("string");
  });

  it.each(["en", "id", "zh_TWC"])("%s 的 controlSettingsGroup 里没有导出菜单项", (name) => {
    const locale = loadLocale(name);
    const group = locale.controlSettingsGroup ?? {};
    for (const id of ["exportPdfAll", "exportPdfRegion", "exportSvgAll", "exportSvgSelected", "exportPngLegacy"]) {
      expect(group[id]).toBeUndefined();
    }
  });
});
