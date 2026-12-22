import { Project, service } from "@/core/Project";
import { PDF_REGION_PICK_MOUSE_MODE, Settings } from "@/core/service/Settings";
import { Section } from "@/core/stage/stageObject/entity/Section";
import { CursorNameEnum } from "@/types/cursors";
import { sleep } from "@/utils/sleep";
import { Vector } from "@graphif/data-structures";
import { Rectangle } from "@graphif/shapes";
import { save } from "@tauri-apps/plugin-dialog";
import { exists, writeFile } from "@tauri-apps/plugin-fs";
import i18next from "i18next";
import { toast } from "sonner";

/**
 * 导出 PDF（全部内容）时用的页面尺寸与边距，单位 pt。
 *
 * A4 横向：297mm x 210mm，即 841.89pt x 595.28pt。
 * 用横向是刻意选择：纵向页在内容很宽时更容易把一个主题压扁或切断，
 * 横向页能在一页内放下更宽的分组框。
 */
export const PDF_PAGE_WIDTH_PT = 841.89;
export const PDF_PAGE_HEIGHT_PT = 595.28;
export const PDF_PAGE_MARGIN_PT = 36;
export const PDF_BLOCK_GAP_PT = 24;
/** 单个分组框渲染图的边长上限（px），与新版导出 PNG 的建议上限一致。 */
export const PDF_MAX_RENDER_DIMENSION_PX = 4096;
/** 渲染时给分组框外扩的留白（世界坐标单位），避免框线被裁掉。 */
export const PDF_RENDER_MARGIN = 40;
/** 框选区域导出时矩形的最小边长（世界坐标单位），更小视为误操作直接取消。 */
export const PDF_MIN_REGION_SIZE = 5;

/**
 * 框选的矩形是否够大到可以导出：宽、高都要达到最小边长。
 * 随手一点出来的零尺寸矩形会在这里被拦下。
 */
export function isValidRegionRect(rect: Rectangle): boolean {
  return rect.width >= PDF_MIN_REGION_SIZE && rect.height >= PDF_MIN_REGION_SIZE;
}

/**
 * 渲染前给矩形外扩留白：全部导出用 40 单位避免框线被裁掉；
 * 框选区域导出传 0，严格按拖出的矩形原样渲染。
 */
export function expandRectForRender(rect: Rectangle, margin: number): Rectangle {
  if (margin === 0) {
    return rect.clone();
  }
  return new Rectangle(
    rect.location.subtract(new Vector(margin, margin)),
    rect.size.add(new Vector(margin * 2, margin * 2)),
  );
}

/** 碰撞箱能和矩形判交的对象（实体/连线），供框选区域判空用。 */
export interface RegionContentObject {
  collisionBox: { isIntersectsWithRectangle(rect: Rectangle): boolean };
}

/**
 * 框选矩形里有没有内容：任一对象的碰撞箱碰到矩形就算有。
 * 只做判空用，渲染本身按相机视口出图，不按这个结果裁剪。
 */
export function hasContentInRegion(rect: Rectangle, objects: RegionContentObject[]): boolean {
  return objects.some((obj) => obj.collisionBox.isIntersectsWithRectangle(rect));
}

export interface PdfBlockSize {
  widthPt: number;
  heightPt: number;
}

/**
 * 把一个内容块等比缩放到能放进一页内容区内。
 * 只缩小、不放大：块本身比页面小就按原尺寸放，不拉伸；
 * 块比页面大就整体缩小到恰好放进一页，绝不从中间切开。
 */
export function fitBlockToPageSize(block: PdfBlockSize, contentWidthPt: number, contentHeightPt: number): PdfBlockSize {
  if (block.widthPt <= 0 || block.heightPt <= 0) {
    return { widthPt: 0, heightPt: 0 };
  }
  const scale = Math.min(1, contentWidthPt / block.widthPt, contentHeightPt / block.heightPt);
  return { widthPt: block.widthPt * scale, heightPt: block.heightPt * scale };
}

/**
 * 把内容块按顺序装进 A4 横向页。
 *
 * 原子性保证：一个块（一个分组框 / 一组未分组内容）要么整块在当前页，
 * 要么整块移到下一页，永远不会被拆到两页上。
 * 不同块之间可以换页，切分点只落在块与块之间的空隙。
 *
 * @param blocks 已按阅读顺序排好的块（先按上、再按左）
 * @returns 每页放的块下标，例如 [[0, 1], [2]]
 */
/**
 * 按分组框拆分导出时，把一个框等比放大或缩小到恰好填满一页内容区。
 * 与全部导出不同：小框也放大，避免打开后还要手动放大很多倍；
 * 大框整体缩小进一页，不在框内部拆页。
 */
export function fitBlockToFillPageSize(
  block: PdfBlockSize,
  contentWidthPt: number,
  contentHeightPt: number,
): PdfBlockSize {
  if (block.widthPt <= 0 || block.heightPt <= 0) {
    return { widthPt: 0, heightPt: 0 };
  }
  const scale = Math.min(contentWidthPt / block.widthPt, contentHeightPt / block.heightPt);
  return { widthPt: block.widthPt * scale, heightPt: block.heightPt * scale };
}

/** 分组标题转成可用的文件名片段：去掉路径非法字符，空标题用兜底名。 */
export function sanitizePdfFileName(label: string): string {
  const cleaned = label
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  return cleaned === "" ? "未命名分组" : cleaned.slice(0, 80);
}

export function paginateBlocks(
  blocks: PdfBlockSize[],
  contentWidthPt: number,
  contentHeightPt: number,
  gapPt: number = PDF_BLOCK_GAP_PT,
): number[][] {
  const pages: number[][] = [];
  let currentPage: number[] = [];
  let usedHeightPt = 0;

  blocks.forEach((block, index) => {
    const fitted = fitBlockToPageSize(block, contentWidthPt, contentHeightPt);
    if (fitted.heightPt <= 0) {
      return;
    }
    const neededHeightPt = currentPage.length === 0 ? fitted.heightPt : usedHeightPt + gapPt + fitted.heightPt;
    if (currentPage.length > 0 && neededHeightPt > contentHeightPt) {
      pages.push(currentPage);
      currentPage = [index];
      usedHeightPt = fitted.heightPt;
    } else {
      currentPage.push(index);
      usedHeightPt = neededHeightPt;
    }
  });

  if (currentPage.length > 0) {
    pages.push(currentPage);
  }
  return pages;
}

interface RenderedBlock {
  label: string;
  pngBytes: Uint8Array;
  /** 图片像素尺寸，用于换算放到 PDF 里时的 pt 尺寸（按 96dpi 换算，见下方注释）。 */
  pixelWidth: number;
  pixelHeight: number;
}

/**
 * 将整个舞台导出为图片型 PDF（全部内容），或把框选的矩形区域导出为一页 PDF。
 *
 * 全部导出：分组框是原子单位：一个分组框（一个主题）永远完整地在一页上，
 * 切分只发生在不同分组框之间；未分组的散落内容合并成一个块，同样不切开。
 * 清晰度优先：小分组框会放大渲染（最高 3 倍），大分组框按边长 4096px 封顶。
 *
 * 区域导出：严格按拖出的矩形原样渲染，不吸附、不外扩留白，
 * 框线处的内容直接截断（用户明确选的，哪怕会切开一个分组也照做）。
 *
 * 已知取舍（v1 不做）：跨分组框的连线在按框渲染时会被截断到框边界，
 * 只保留框内部分；想保留完整跨框连线要改成整画布一次渲染再切片，
 * 那会牺牲小图的清晰度。图片型 PDF 的文字不可选、不可搜索，是按需求取舍的。
 */
@service("stageExportPdf")
export class StageExportPdf {
  constructor(private readonly project: Project) {}

  /** 框选拾取模式开关，进入后等用户在画布上拖矩形。 */
  private regionPicking = false;
  /** 框选起点（世界坐标），松开前用来和当前点算矩形。 */
  private regionPickStart: Vector | null = null;
  /** 当前正在框的矩形（世界坐标），供渲染覆盖层画虚线框。 */
  private regionPickRect: Rectangle | null = null;

  /** 是否正处在框选区域导出的拾取模式。 */
  isRegionPicking(): boolean {
    return this.regionPicking;
  }

  /** 当前正在框的矩形（世界坐标），供渲染覆盖层画虚线框。 */
  getRegionPickRect(): Rectangle | null {
    return this.regionPickRect;
  }

  /**
   * 进入框选模式：光标变十字，等用户在画布上拖矩形。
   * 舞台是空的就直接提示，不进模式。
   */
  startRegionPick(): void {
    if (this.regionPicking) {
      return;
    }
    if (this.project.stageManager.isEmpty()) {
      toast.warning("舞台上没有内容");
      return;
    }
    this.regionPicking = true;
    this.regionPickStart = null;
    this.regionPickRect = null;
    Settings.mouseLeftMode = PDF_REGION_PICK_MOUSE_MODE;
    this.project.controller.setCursorName(CursorNameEnum.Crosshair);
    toast("拖出一个矩形框选要导出的区域，Esc 取消");
  }

  /** 框选按下：记下起点，矩形从零尺寸开始。 */
  beginRegionPick(start: Vector): void {
    if (!this.regionPicking) {
      return;
    }
    this.regionPickStart = start.clone();
    this.regionPickRect = new Rectangle(start.clone(), Vector.getZero());
  }

  /** 框选拖动：按起点和当前点更新矩形，任意方向拖都归一化。 */
  updateRegionPick(end: Vector): void {
    if (!this.regionPicking || !this.regionPickStart) {
      return;
    }
    this.regionPickRect = Rectangle.fromTwoPoints(this.regionPickStart, end);
  }

  /**
   * 框选松开：矩形太小视为误操作，直接取消；
   * 否则返回原样矩形。两种情况都退出框选模式、恢复光标和左键模式。
   */
  finishRegionPick(): Rectangle | null {
    if (!this.regionPicking) {
      return null;
    }
    const rect = this.regionPickRect;
    this.cancelRegionPick();
    if (!rect || !isValidRegionRect(rect)) {
      return null;
    }
    return rect;
  }

  /**
   * 退出框选模式：清掉矩形、恢复光标；
   * 还在框选模式里时把左键模式恢复成默认（切到别的工具时模式已经变了，就不动它）。
   */
  cancelRegionPick(): void {
    if (!this.regionPicking) {
      return;
    }
    this.regionPicking = false;
    this.regionPickStart = null;
    this.regionPickRect = null;
    this.project.controller.setCursorName(CursorNameEnum.Default);
    if (Settings.mouseLeftMode === PDF_REGION_PICK_MOUSE_MODE) {
      Settings.mouseLeftMode = "selectAndMove";
    }
  }

  /**
   * 框选松开后的收尾：矩形太小直接取消；框里没内容只警告不导出；
   * 否则弹 PDF 保存框，按原样矩形导出一页 A4 横向 PDF。
   */
  async confirmRegionPickAndExport(): Promise<void> {
    const rect = this.finishRegionPick();
    if (!rect) {
      return;
    }
    if (!this.hasContentInRegion_(rect)) {
      toast.warning("框选区域内没有内容");
      return;
    }
    const path = await save({
      title: i18next.t("file.exportAsPDF", { ns: "globalMenu" }),
      filters: [{ name: "Portable Document Format", extensions: ["pdf"] }],
    });
    if (!path) {
      return;
    }
    await this.exportRegionToPdfFile(rect, path);
  }

  /**
   * 把拖出的矩形原样导出为一页 A4 横向图片型 PDF。
   * 与全部导出共用渲染与拼页逻辑，区别是只渲一个块、且不外扩留白。
   */
  async exportRegionToPdfFile(rect: Rectangle, filePath: string): Promise<void> {
    // 渲染时去掉选中框，避免绿框被画进导出图；结束后恢复选中状态。
    const selectedUuids = this.project.stageManager.getSelectedStageObjects().map((obj) => obj.uuid);
    this.project.stageManager.clearSelectAll();
    const progressToastId = "export-pdf-progress";
    toast.loading("正在导出 PDF…", { id: progressToastId });
    try {
      const png = await this.renderBlockToPng_(rect, 0);
      if (!png) {
        toast.error("导出 PDF 失败：没有成功渲染任何内容", { id: progressToastId });
        return;
      }
      const pdfBytes = await this.buildPdf_([
        {
          label: "框选区域",
          pngBytes: new Uint8Array(await png.blob.arrayBuffer()),
          pixelWidth: png.pixelWidth,
          pixelHeight: png.pixelHeight,
        },
      ]);
      await writeFile(filePath, pdfBytes);
      toast.success("导出成功", { id: progressToastId });
    } finally {
      this.project.stageManager.clearSelectAll();
      selectedUuids.forEach((uuid) => {
        const obj = this.project.stageManager.get(uuid);
        if (obj) {
          obj.isSelected = true;
        }
      });
    }
  }

  /** 框选矩形里有没有可见内容：实体按碰撞箱判交，折叠隐藏的实体不算。 */
  private hasContentInRegion_(rect: Rectangle): boolean {
    const entities = this.project.stageManager.getEntities().filter((entity) => !entity.isHiddenBySectionCollapse);
    const associations = this.project.stageManager.getAssociations();
    return hasContentInRegion(rect, [...entities, ...associations]);
  }

  /**
   * 导出全部内容为 PDF，保存到 filePath（调用方先弹保存对话框拿到路径）。
   */
  async exportStageToPdfFile(filePath: string): Promise<void> {
    if (this.project.stageManager.isEmpty()) {
      toast.warning("舞台上没有内容");
      return;
    }

    const blocks = this.collectAtomicBlocks();
    if (blocks.length === 0) {
      toast.warning("舞台上没有内容");
      return;
    }

    // 渲染时去掉选中框，避免绿框被画进导出图；结束后恢复选中状态。
    const selectedUuids = this.project.stageManager.getSelectedStageObjects().map((obj) => obj.uuid);
    this.project.stageManager.clearSelectAll();
    // 一个 toast 显示整个导出进度，避免大工程体感像卡死。
    const progressToastId = "export-pdf-progress";
    toast.loading("正在导出 PDF…", { id: progressToastId });
    try {
      const rendered: RenderedBlock[] = [];
      const failedLabels: string[] = [];
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        toast.loading(`正在渲染第 ${i + 1}/${blocks.length} 个分组：${block.label}…`, {
          id: progressToastId,
        });
        try {
          const png = await this.renderBlockToPng_(block.rect);
          if (!png) {
            failedLabels.push(block.label);
            continue;
          }
          rendered.push({
            label: block.label,
            pngBytes: new Uint8Array(await png.blob.arrayBuffer()),
            pixelWidth: png.pixelWidth,
            pixelHeight: png.pixelHeight,
          });
        } catch (error) {
          console.error(`导出 PDF：渲染「${block.label}」失败`, error);
          failedLabels.push(block.label);
        }
      }

      if (rendered.length === 0) {
        toast.error("导出 PDF 失败：没有成功渲染任何内容", { id: progressToastId });
        return;
      }

      toast.loading("正在生成 PDF 文件…", { id: progressToastId });
      const pdfBytes = await this.buildPdf_(rendered);
      await writeFile(filePath, pdfBytes);

      if (failedLabels.length > 0) {
        toast.warning(`导出完成，但以下内容渲染失败、未放进 PDF：${failedLabels.join("、")}`, {
          id: progressToastId,
        });
      } else {
        toast.success("导出成功", { id: progressToastId });
      }
    } finally {
      this.project.stageManager.clearSelectAll();
      selectedUuids.forEach((uuid) => {
        const obj = this.project.stageManager.get(uuid);
        if (obj) {
          obj.isSelected = true;
        }
      });
    }
  }

  /**
   * 按顶层分组框拆分导出：几个框几个 PDF，每个框只出一页并放大填满
   * A4 横向，不在框内部拆页；未分组内容单独一个文件。
   * 文件名按先上后左编号，目标文件夹里已有同名文件时自动加序号不覆盖。
   */
  async exportSectionsToPdfFiles(folderPath: string): Promise<void> {
    if (this.project.stageManager.isEmpty()) {
      toast.warning("舞台上没有内容");
      return;
    }
    const blocks = this.collectAtomicBlocks();
    if (blocks.length === 0) {
      toast.warning("舞台上没有内容");
      return;
    }

    const selectedUuids = this.project.stageManager.getSelectedStageObjects().map((obj) => obj.uuid);
    this.project.stageManager.clearSelectAll();
    const progressToastId = "export-pdf-progress";
    toast.loading("正在按分组框拆分导出 PDF…", { id: progressToastId });
    const separator = folderPath.includes("\\") ? "\\" : "/";
    const baseFolder = folderPath.replace(/[\\/]+$/, "");
    const failedLabels: string[] = [];
    let exportedCount = 0;
    try {
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        toast.loading(`正在导出第 ${i + 1}/${blocks.length} 个分组：${block.label}…`, {
          id: progressToastId,
        });
        try {
          const png = await this.renderBlockToPng_(block.rect);
          if (!png) {
            failedLabels.push(block.label);
            continue;
          }
          const pdfBytes = await this.buildPdf_(
            [
              {
                label: block.label,
                pngBytes: new Uint8Array(await png.blob.arrayBuffer()),
                pixelWidth: png.pixelWidth,
                pixelHeight: png.pixelHeight,
              },
            ],
            true,
          );
          const prefix = String(i + 1).padStart(2, "0");
          const baseName = `${prefix}-${sanitizePdfFileName(block.label)}`;
          let filePath = `${baseFolder}${separator}${baseName}.pdf`;
          let suffix = 2;
          while (await exists(filePath)) {
            filePath = `${baseFolder}${separator}${baseName} (${suffix}).pdf`;
            suffix++;
          }
          await writeFile(filePath, pdfBytes);
          exportedCount++;
        } catch (error) {
          console.error(`按分组框拆分导出 PDF：「${block.label}」失败`, error);
          failedLabels.push(block.label);
        }
      }
      if (exportedCount === 0) {
        toast.error("拆分导出失败：没有成功生成任何 PDF", { id: progressToastId });
      } else if (failedLabels.length > 0) {
        toast.warning(`已导出 ${exportedCount} 个 PDF，但以下分组失败：${failedLabels.join("、")}`, {
          id: progressToastId,
        });
      } else {
        toast.success(`已按分组框拆分导出 ${exportedCount} 个 PDF`, { id: progressToastId });
      }
    } finally {
      this.project.stageManager.clearSelectAll();
      selectedUuids.forEach((uuid) => {
        const obj = this.project.stageManager.get(uuid);
        if (obj) {
          obj.isSelected = true;
        }
      });
    }
  }

  /**
   * 收集原子块：每个顶层分组框一块，未分组的散落内容合并成一块。
   * 按先上后左排序，就是 PDF 里的阅读顺序。
   */
  private collectAtomicBlocks(): { label: string; rect: Rectangle }[] {
    const blocks: { label: string; rect: Rectangle }[] = [];

    for (const section of this.project.stageManager.getRootSections()) {
      const rect = section.collisionBox.getRectangle();
      if (rect.size.x <= 0 || rect.size.y <= 0) {
        continue;
      }
      blocks.push({
        label: section.text === "" ? "未命名分组" : section.text,
        rect,
      });
    }

    const ungrouped = this.project.stageManager.getTopLevelEntities().filter((entity) => !(entity instanceof Section));
    if (ungrouped.length > 0) {
      const rect = Rectangle.getBoundingRectangle(ungrouped.map((entity) => entity.collisionBox.getRectangle()));
      if (rect.size.x > 0 && rect.size.y > 0) {
        blocks.push({ label: "未分组内容", rect });
      }
    }

    blocks.sort((a, b) => {
      if (a.rect.top !== b.rect.top) {
        return a.rect.top - b.rect.top;
      }
      return a.rect.left - b.rect.left;
    });
    return blocks;
  }

  /**
   * 把一个矩形区域渲染成 PNG Blob。
   * 做法与 GenerateScreenshot.renderProjectToBlob 相同（临时 Canvas + 相机），
   * 区别是小矩形会放大渲染：scale = min(3, 4096 / 最长边)，保证小分组框
   * 放进 A4 横向页后仍然清晰；大矩形按 4096px 封顶缩小。
   * margin 控制外扩留白：全部导出用默认 40，框选区域导出传 0 原样渲染。
   * 返回的 Blob 同时带上像素尺寸，供 PDF 排版换算用。
   */
  private async renderBlockToPng_(
    targetRect: Rectangle,
    margin: number = PDF_RENDER_MARGIN,
  ): Promise<{ blob: Blob; pixelWidth: number; pixelHeight: number } | undefined> {
    const expandedRect = expandRectForRender(targetRect, margin);

    const longestSide = Math.max(expandedRect.width, expandedRect.height);
    if (longestSide <= 0) {
      return undefined;
    }
    // 放大上限 3 倍：再大对清晰度提升有限，反而容易爆内存。
    const scaleFactor = Math.min(3, PDF_MAX_RENDER_DIMENSION_PX / longestSide);

    const originalScale = this.project.camera.currentScale;
    const originalTargetScale = this.project.camera.targetScale;
    const originalLocation = this.project.camera.location.clone();

    this.project.camera.currentScale = scaleFactor;
    this.project.camera.targetScale = scaleFactor;
    this.project.camera.location = expandedRect.center;

    const tempCanvas = document.createElement("canvas");
    const deviceScale = window.devicePixelRatio;
    const canvasWidth = Math.min(expandedRect.width * scaleFactor + 2, PDF_MAX_RENDER_DIMENSION_PX + 2);
    const canvasHeight = Math.min(expandedRect.height * scaleFactor + 2, PDF_MAX_RENDER_DIMENSION_PX + 2);
    tempCanvas.width = canvasWidth * deviceScale;
    tempCanvas.height = canvasHeight * deviceScale;
    tempCanvas.style.width = `${canvasWidth}px`;
    tempCanvas.style.height = `${canvasHeight}px`;
    const tempCtx = tempCanvas.getContext("2d")!;
    tempCtx.scale(deviceScale, deviceScale);

    const originalCanvas = this.project.canvas.element;
    const originalRendererWidth = this.project.renderer.w;
    const originalRendererHeight = this.project.renderer.h;

    try {
      this.project.canvas.element = tempCanvas;
      this.project.canvas.ctx = tempCtx;
      this.project.renderer.w = canvasWidth;
      this.project.renderer.h = canvasHeight;

      this.project.loop();
      await this.waitForRenderFrames_();
      this.project.pause();

      const blob = await new Promise<Blob>((resolve) => {
        tempCanvas.toBlob((blob) => {
          if (blob) {
            resolve(blob);
          } else {
            resolve(new Blob());
          }
        }, "image/png");
      });
      if (blob.size === 0) {
        return undefined;
      }
      return { blob, pixelWidth: tempCanvas.width, pixelHeight: tempCanvas.height };
    } finally {
      this.project.canvas.element = originalCanvas;
      this.project.canvas.ctx = originalCanvas.getContext("2d")!;
      this.project.renderer.w = originalRendererWidth;
      this.project.renderer.h = originalRendererHeight;
      this.project.camera.currentScale = originalScale;
      this.project.camera.targetScale = originalTargetScale;
      this.project.camera.location = originalLocation;
      tempCanvas.remove();
    }
  }

  /**
   * 等渲染器实际画出新帧再继续，而不是每块固定等 1 秒：
   * 画得快时几十毫秒就够，画得慢时最多等 3 秒兜底。
   * 做法与 StageExportPng 相同（看 frameIndex 前进），再加 200ms 保底，
   * 给图片、LaTeX 这类异步内容一点加载时间。
   */
  private async waitForRenderFrames_(): Promise<void> {
    const startFrame = this.project.renderer.frameIndex;
    const startTime = Date.now();
    const timeoutMs = 3000;
    while (Date.now() - startTime < timeoutMs) {
      const framesAdvanced = this.project.renderer.frameIndex - startFrame;
      const elapsedMs = Date.now() - startTime;
      if (framesAdvanced >= 2 && elapsedMs >= 200) {
        return;
      }
      await sleep(50);
    }
  }

  private async buildPdf_(rendered: RenderedBlock[], fillSinglePage = false): Promise<Uint8Array> {
    // pdf-lib 已在依赖里（富文本编辑器导出 PDF 也在用它），动态引入避免常驻包体积。
    const PDFLib = await import("pdf-lib");
    const pdfDoc = await PDFLib.PDFDocument.create();

    const contentWidthPt = PDF_PAGE_WIDTH_PT - PDF_PAGE_MARGIN_PT * 2;
    const contentHeightPt = PDF_PAGE_HEIGHT_PT - PDF_PAGE_MARGIN_PT * 2;

    // PNG 像素按 96dpi 换算成 pt（1pt = 1/72 英寸，1px @96dpi = 0.75pt），
    // 这样图片在 PDF 里不拉伸，清晰度由渲染时的放大倍数保证。
    const blocks: PdfBlockSize[] = rendered.map((block) => ({
      widthPt: (block.pixelWidth * 72) / 96,
      heightPt: (block.pixelHeight * 72) / 96,
    }));
    const pages = fillSinglePage
      ? blocks.map((_, index) => [index])
      : paginateBlocks(blocks, contentWidthPt, contentHeightPt);

    for (const pageBlocks of pages) {
      const page = pdfDoc.addPage([PDF_PAGE_WIDTH_PT, PDF_PAGE_HEIGHT_PT]);
      let yPt = PDF_PAGE_HEIGHT_PT - PDF_PAGE_MARGIN_PT;
      for (const blockIndex of pageBlocks) {
        const fitted = fillSinglePage
          ? fitBlockToFillPageSize(blocks[blockIndex], contentWidthPt, contentHeightPt)
          : fitBlockToPageSize(blocks[blockIndex], contentWidthPt, contentHeightPt);
        const image = await pdfDoc.embedPng(rendered[blockIndex].pngBytes);
        const xPt = PDF_PAGE_MARGIN_PT + (contentWidthPt - fitted.widthPt) / 2;
        if (fillSinglePage) {
          yPt = PDF_PAGE_MARGIN_PT + (contentHeightPt - fitted.heightPt) / 2;
          page.drawImage(image, { x: xPt, y: yPt, width: fitted.widthPt, height: fitted.heightPt });
        } else {
          yPt -= fitted.heightPt;
          page.drawImage(image, { x: xPt, y: yPt, width: fitted.widthPt, height: fitted.heightPt });
          yPt -= PDF_BLOCK_GAP_PT;
        }
      }
    }

    return await pdfDoc.save();
  }
}
