import type { Project } from "@/core/Project";
import type { StageExportPdf } from "@/core/service/dataGenerateService/stageExportEngine/StageExportPdf";
import { PDF_REGION_PICK_MOUSE_MODE, Settings } from "@/core/service/Settings";
import { ControllerClass } from "@/core/service/controlService/controller/ControllerClass";
import { Vector } from "@graphif/data-structures";

/**
 * 框选区域导出 PDF 的拾取控制器。
 *
 * 只有左键模式是 exportPdfRegion 时才接管鼠标：按下开始框，拖动更新矩形，
 * 松开交给 stageExportPdf 收尾（太小取消、没内容警告、否则弹保存框导出）。
 * Esc、右键、切到别的工具、鼠标移出窗口都会取消，不留残留状态。
 *
 * 平时不干预其他控制器：框选模式是独立的 mouseLeftMode，
 * 选移动、画线等控制器只在 selectAndMove/draw/connectAndCut 下工作。
 */
export class ControllerPdfRegionPickClass extends ControllerClass {
  private _isDragging = false;
  /** 右键取消框选时吃掉接下来那一次右键菜单，免得取消后又弹出菜单。 */
  private _suppressNextContextMenu = false;
  private _unsubscribeMouseLeftMode: (() => void) | null = null;

  constructor(protected readonly project: Project) {
    super(project);
    this._unsubscribeMouseLeftMode = Settings.watch("mouseLeftMode", (mode) => {
      // Controller 在 StageExportPdf 之前加载，watch 注册时会立即回调一次，
      // 那时 stageExportPdf 还不存在，先直接返回。
      const stageExportPdf = (this.project as unknown as { stageExportPdf?: StageExportPdf }).stageExportPdf;
      if (!stageExportPdf) {
        return;
      }
      // 切到别的工具时取消框选（startRegionPick 里已经把状态清掉的情况不会重复触发）。
      if (mode !== PDF_REGION_PICK_MOUSE_MODE && stageExportPdf.isRegionPicking()) {
        this.abandonPick_();
      }
    });
  }

  dispose() {
    super.dispose();
    this._unsubscribeMouseLeftMode?.();
    this._unsubscribeMouseLeftMode = null;
  }

  /** 右键取消框选时吃掉接下来那一次右键菜单，免得取消后又弹出菜单。 */
  consumeSuppressContextMenu(): boolean {
    if (!this._suppressNextContextMenu) {
      return false;
    }
    this._suppressNextContextMenu = false;
    return true;
  }

  /** 不经过 service 的内部清理：只清控制器自己的拖拽状态。 */
  private abandonPick_() {
    this._isDragging = false;
    this._suppressNextContextMenu = false;
    this.project.stageExportPdf.cancelRegionPick();
  }

  public mouseMoveOutWindowForcedShutdown(_outsideLocation: Vector) {
    super.mouseMoveOutWindowForcedShutdown(_outsideLocation);
    this._suppressNextContextMenu = false;
    if (this.project.stageExportPdf?.isRegionPicking()) {
      this.abandonPick_();
    }
  }

  public mousedown: (event: MouseEvent) => void = (event) => {
    if (Settings.mouseLeftMode !== PDF_REGION_PICK_MOUSE_MODE) {
      return;
    }
    // 右键取消框选，并吃掉接下来那一次右键菜单。
    // 先取消再设标志：abandonPick_ 会清掉这个标志，顺序反了就吃不掉菜单。
    if (event.button === 2) {
      this.abandonPick_();
      this._suppressNextContextMenu = true;
      return;
    }
    if (event.button !== 0) {
      return;
    }
    if (this.project.controller.camera.isPreGrabbingWhenSpace) {
      return;
    }
    this._isDragging = true;
    const worldLocation = this.project.renderer.transformView2World(new Vector(event.clientX, event.clientY));
    this.project.stageExportPdf.beginRegionPick(worldLocation);
  };

  public mousemove: (event: MouseEvent) => void = (event) => {
    if (Settings.mouseLeftMode !== PDF_REGION_PICK_MOUSE_MODE) {
      return;
    }
    if (!this._isDragging) {
      return;
    }
    if (!this.project.controller.isMouseDown[0]) {
      return;
    }
    const worldLocation = this.project.renderer.transformView2World(new Vector(event.clientX, event.clientY));
    this.project.stageExportPdf.updateRegionPick(worldLocation);
  };

  public mouseup = (event: MouseEvent) => {
    if (event.button !== 0) {
      return;
    }
    if (Settings.mouseLeftMode !== PDF_REGION_PICK_MOUSE_MODE) {
      return;
    }
    if (!this._isDragging) {
      return;
    }
    this._isDragging = false;
    // 保存框、导出都在 service 里收尾，这里不 await，让鼠标事件先返回。
    void this.project.stageExportPdf.confirmRegionPickAndExport();
  };

  public keydown: (event: KeyboardEvent) => void = (event) => {
    if (event.key !== "Escape") {
      return;
    }
    if (Settings.mouseLeftMode !== PDF_REGION_PICK_MOUSE_MODE) {
      return;
    }
    this.abandonPick_();
  };
}
