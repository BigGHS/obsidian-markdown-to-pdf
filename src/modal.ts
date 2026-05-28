import * as electron from "electron";
import * as fs from "fs/promises";
import { readdirSync } from "fs";
import { ButtonComponent, type FrontMatterCache, Modal, Setting, TFile, TFolder, debounce } from "obsidian";
import path from "path";
import { PageSize } from "./constant";
import i18n, { type Lang } from "./i18n";
import BetterExportPdfPlugin, { type BetterExportPdfPluginSettings } from "./main";
import { exportToPDF, getOutputFile, getOutputPath } from "./pdf";
import { createWebview, fixDoc, getAllStyles, getPatchStyle, renderMarkdown, type ParamType } from "./render";
import { isNumber, mm2px, px2mm, safeParseFloat, safeParseInt, traverseFolder } from "./utils";
import Progress from "./Progress.svelte";
import { mount, unmount } from "svelte";
import pLimit from "p-limit";
export type PageSizeType = electron.PrintToPDFOptions["pageSize"];

/** Recursively resolve @import statements in a CSS snippet file, inlining them. */
async function resolveSnippetImports(cssFilePath: string, visited = new Set<string>()): Promise<string> {
  if (visited.has(cssFilePath)) return "";
  visited.add(cssFilePath);
  const dir = path.dirname(cssFilePath);
  let css = await fs.readFile(cssFilePath, { encoding: "utf8" });
  const importRe = /@import\s+['"]([^'"]+)['"]\s*;/g;
  const replacements: Array<{ match: string; content: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(css)) !== null) {
    const importPath = path.resolve(dir, m[1]);
    try {
      const imported = await resolveSnippetImports(importPath, visited);
      replacements.push({ match: m[0], content: imported });
    } catch {
      replacements.push({ match: m[0], content: "" });
    }
  }
  for (const { match, content } of replacements) {
    css = css.replace(match, content);
  }
  return css;
}

/** Extract the inner content of all @media print { ... } blocks using brace counting. */
function extractMediaPrint(css: string): string {
  const needle = "@media print";
  let result = "";
  let i = 0;
  while (i < css.length) {
    const idx = css.indexOf(needle, i);
    if (idx === -1) break;
    // advance past the opening brace
    let j = idx + needle.length;
    while (j < css.length && css[j] !== "{") j++;
    j++; // skip '{'
    let depth = 1;
    const start = j;
    while (j < css.length && depth > 0) {
      if (css[j] === "{") depth++;
      else if (css[j] === "}") depth--;
      j++;
    }
    result += css.slice(start, j - 1) + "\n";
    i = j;
  }
  return result;
}

export interface TConfig {
  pageSize: PageSizeType | "Custom";
  pageWidth?: string;
  pageHeight?: string;

  marginType: string;
  open: boolean;
  landscape: boolean;
  scale: number;
  showTitle: boolean;
  includeComments: boolean;
  displayHeader: boolean;
  skipFirstPageHeader: boolean;
  displayFooter: boolean;

  marginTop?: string;
  marginBottom?: string;
  marginLeft?: string;
  marginRight?: string;

  headerTemplate?: string;
  footerTemplate?: string;
  headerFile?: string;
  footerFile?: string;

  cssSnippet?: string;

  multiple?: boolean;
}

export type DocType = { doc: Document; frontMatter?: FrontMatterCache; file: TFile };

type Callback = (conf: TConfig) => void;

function fullWidthButton(button: ButtonComponent) {
  button.buttonEl.setAttribute("style", `margin: "0 auto"; width: -webkit-fill-available`);
}

function setInputWidth(inputEl: HTMLInputElement) {
  inputEl.setAttribute("style", `width: 100px;`);
}

export class ExportConfigModal extends Modal {
  config: TConfig;
  canceled: boolean;
  multiplePdf?: boolean;
  callback: Callback;
  plugin: BetterExportPdfPlugin;
  file: TFile | TFolder;
  preview: electron.WebviewTag;
  webviews: electron.WebviewTag[];
  previewDiv: HTMLDivElement;
  completed: boolean;
  docs: DocType[];
  title: string;
  frontMatter: FrontMatterCache;
  i18n: Lang;
  scale: number;
  // @ts-ignore
  svelte: Progress;

  constructor(plugin: BetterExportPdfPlugin, file: TFile | TFolder, multiplePdf?: boolean) {
    super(plugin.app);
    this.canceled = true;
    this.plugin = plugin;
    this.file = file;
    this.completed = false;
    this.i18n = i18n.current;
    this.docs = [];
    this.scale = 0.75;
    this.webviews = [];
    this.multiplePdf = multiplePdf;

    this.config = {
      // Export-specific defaults — prevConfig overrides these to remember last export
      pageSize: "A4",
      marginType: "1",
      open: true,
      scale: 100,
      landscape: false,
      marginTop: "10",
      marginBottom: "10",
      marginLeft: "10",
      marginRight: "10",
      cssSnippet: "0",
      ...(plugin.settings?.prevConfig ?? {}),
      // Plugin settings always win — these reflect what the user set in the settings panel
      showTitle: plugin.settings.showTitle ?? true,
      includeComments: plugin.settings.includeComments ?? false,
      displayHeader: plugin.settings.displayHeader ?? true,
      skipFirstPageHeader: plugin.settings.skipFirstPageHeader ?? false,
      displayFooter: plugin.settings.displayFooter ?? true,
      headerTemplate: plugin.settings.headerTemplate,
      footerTemplate: plugin.settings.footerTemplate,
    } as TConfig;
  }

  getFileCache(file: TFile) {
    return this.app.metadataCache.getFileCache(file);
  }

  async getAllFiles() {
    const app = this.plugin.app;
    const data: ParamType[] = [];
    const docs: DocType[] = [];
    if (this.file instanceof TFolder) {
      const files = traverseFolder(this.file);
      for (const file of files) {
        data.push({
          app,
          file,
          config: this.config,
        });
      }
    } else {
      const { doc, frontMatter, file } = await renderMarkdown({ app, file: this.file, config: this.config });
      docs.push({ doc, frontMatter, file });
      if (frontMatter.toc) {
        const files = this.parseToc(doc);
        for (const item of files) {
          data.push({
            app,
            file: item.file,
            config: this.config,
            extra: item,
          });
        }
      }
    }
    return { data, docs };
  }

  async renderFiles(data: ParamType[], docs?: DocType[], cb?: (i: number) => void) {
    const concurrency = safeParseInt(this.plugin.settings.concurrency) || 5;
    const limit = pLimit(concurrency);

    const inputs = data.map((param, i) =>
      limit(async () => {
        const res = await renderMarkdown(param);
        cb?.(i);
        return res;
      }),
    );
    let _docs = [...(docs ?? []), ...(await Promise.all(inputs))];

    if (this.file instanceof TFile) {
      const leaf = this.app.workspace.getLeaf();
      await leaf.openFile(this.file);
    }

    if (!this.multiplePdf) {
      const tocIds = data.map((p) => p.extra?.id).filter(Boolean) as string[];
      const inlineMode = docs?.[0]?.frontMatter?.inline === true || docs?.[0]?.frontMatter?.inline === "true";
      if (tocIds.length > 0 && docs?.length === 1 && inlineMode) {
        _docs = this.mergeTocDoc(docs[0], _docs.slice(1), tocIds);
      } else {
        _docs = this.mergeDoc(_docs);
      }
    }
    this.docs = _docs.map(({ doc, ...rest }) => {
      return { ...rest, doc: fixDoc(doc, doc.title) };
    });
  }
  parseToc(doc: Document) {
    const cache = this.getFileCache(this.file as TFile);
    const files =
      cache?.links
        ?.map(({ link, displayText }) => {
          const id = crypto.randomUUID();
          const elem = doc.querySelector(`a[data-href="${link}"]`) as HTMLAnchorElement;
          if (elem) {
            elem.href = `#${id}`;
            const para = elem.closest("p");
            const placeholder = doc.createElement("div");
            placeholder.id = `toc-insert-${id}`;
            if (para && para.textContent?.trim() === elem.textContent?.trim()) {
              para.replaceWith(placeholder);
            } else {
              elem.replaceWith(placeholder);
            }
          }
          return {
            title: displayText,
            file: this.app.metadataCache.getFirstLinkpathDest(link, this.file.path) as TFile,
            id,
          };
        })
        .filter((item) => item.file instanceof TFile) ?? [];
    return files;
  }

  mergeDoc(docs: DocType[]) {
    const { doc: doc0, frontMatter, file } = docs[0];
    const sections = [];
    for (const { doc } of docs) {
      const element = doc.querySelector(".markdown-preview-view");

      if (element) {
        const section = doc0.createElement("section");
        Array.from(element.children).forEach((child) => {
          section.appendChild(doc0.importNode(child, true));
        });

        sections.push(section);
      }
    }
    const root = doc0.querySelector(".markdown-preview-view");
    if (root) {
      root.innerHTML = "";
    }
    sections.forEach((section) => {
      root?.appendChild(section);
    });

    return [{ doc: doc0, frontMatter, file }];
  }

  mergeTocDoc(main: DocType, tocDocs: DocType[], ids: string[]) {
    const { doc, frontMatter, file } = main;
    for (let i = 0; i < tocDocs.length; i++) {
      const placeholder = doc.getElementById(`toc-insert-${ids[i]}`);
      if (!placeholder) continue;
      const content = tocDocs[i].doc.querySelector(".markdown-preview-view");
      if (content) {
        const section = doc.createElement("section");
        section.className = "toc-section";
        Array.from(content.children).forEach((child) => {
          section.appendChild(doc.importNode(child, true));
        });
        placeholder.replaceWith(section);
      }
    }
    return [{ doc, frontMatter, file }];
  }

  calcPageSize(element?: HTMLDivElement, config?: TConfig) {
    const { pageSize, pageWidth } = config ?? this.config;
    const el = element ?? this.previewDiv;
    const width = PageSize?.[pageSize as string]?.[0] ?? safeParseFloat(pageWidth as string, 210);
    const scale = Math.floor((mm2px(width) / el.offsetWidth) * 100) / 100;
    this.webviews.forEach((wb) => {
      wb.style.transform = `scale(${1 / scale},${1 / scale})`;
      wb.style.width = `calc(${scale} * 100%)`;
      wb.style.height = `calc(${scale} * 100%)`;
    });
    this.scale = scale;
    return scale;
  }

  async calcWebviewSize() {
    await sleep(500);
    this.webviews.forEach(async (e, i) => {
      const [width, height] = await e.executeJavaScript("[document.body.offsetWidth, document.body.offsetHeight]");
      const sizeEl = e.parentNode?.querySelector(".print-size");
      if (sizeEl) {
        sizeEl.innerHTML = `${width}×${height}px\n${px2mm(width)}×${px2mm(height)}mm`;
      }
    });
  }

  async togglePrintSize() {
    document.querySelectorAll(".print-size")?.forEach((sizeEl: HTMLDivElement) => {
      if (this.config["pageSize"] == "Custom") {
        sizeEl.style.visibility = "visible";
      } else {
        sizeEl.style.visibility = "hidden";
      }
    });
  }

  makeWebviewJs(doc: Document) {
    return `
      document.body.innerHTML = decodeURIComponent(\`${encodeURIComponent(doc.body.innerHTML)}\`);
      document.head.innerHTML = decodeURIComponent(\`${encodeURIComponent(document.head.innerHTML)}\`);
      
      // Function to recursively decode and replace innerHTML of span.markdown-embed elements
      function decodeAndReplaceEmbed(element) {
				// Replace the innerHTML with the decoded content
				element.innerHTML = decodeURIComponent(element.innerHTML);
				// Check if the new content contains further span.markdown-embed elements
				const newEmbeds = element.querySelectorAll("span.markdown-embed");
				newEmbeds.forEach(decodeAndReplaceEmbed);
      }
      
      // Start the process with all span.markdown-embed elements in the document
      document.querySelectorAll("span.markdown-embed").forEach(decodeAndReplaceEmbed);

      document.body.setAttribute("class", \`${document.body.getAttribute("class")}\`)
      document.body.setAttribute("style", \`${document.body.getAttribute("style")}\`)
      document.body.addClass("theme-light");
      document.body.removeClass("theme-dark");
      document.title = \`${doc.title}\`;
      `;
  }
  /**
   * append webview
   * @param e HTMLDivElement
   * @param render Rerender or not
   */
  async appendWebview(e: HTMLDivElement, doc: Document) {
    const webview = createWebview(this.scale);
    const preview = e.appendChild(webview);
    this.webviews.push(preview);
    this.preview = preview;
    preview.addEventListener("dom-ready", async (e) => {
      this.completed = true;
      getAllStyles().forEach(async (css) => {
        await preview.insertCSS(css);
      });
      if (this.config.cssSnippet && this.config.cssSnippet != "0") {
        try {
          const resolvedCss = await resolveSnippetImports(this.config.cssSnippet);
          // Extract content inside @media print { ... } blocks using brace-counting
          // so it applies unconditionally in the preview (not just at print time)
          const printCss = extractMediaPrint(resolvedCss);
          if (printCss) await preview.insertCSS(printCss);
          await preview.insertCSS(resolvedCss);
        } catch (error) {
          console.warn(error);
        }
      }
      await preview.executeJavaScript(this.makeWebviewJs(doc));
      getPatchStyle().forEach(async (css) => {
        await preview.insertCSS(css);
      });
    });
  }
  async appendWebviews(el: HTMLDivElement, render = true) {
    el.empty();
    if (render) {
      // await this.renderFiles(el);
      // @ts-ignore
      this.svelte = mount(Progress, {
        target: el,
        props: {
          startCount: 5,
        },
      });
      const { data, docs } = await this.getAllFiles();
      this.svelte.initRenderStates(data);
      await this.renderFiles(data, docs, this.svelte.updateRenderStates);
    }
    el.empty();
    this.webviews = [];
    await Promise.all(
      this.docs?.map(async ({ doc }, i) => {
        if (this.multiplePdf) {
          el.createDiv({
            text: `${i + 1}-${doc.title}`,
            attr: { class: "filename" },
          });
        }
        const div = el.createDiv({ attr: { class: "webview-wrapper" } });
        div.createDiv({ attr: { class: "print-size" } });
        await this.appendWebview(div, doc);
      }),
    );
    await this.calcWebviewSize();
  }
  async onOpen() {
    this.contentEl.empty();

    // Apply saved (or default) dialog size and make it resizable
    // Discard any saved px value that's suspiciously small (bad save from earlier bug)
    const rawWidth = this.plugin.settings.dialogWidth;
    const rawHeight = this.plugin.settings.dialogHeight;
    const savedW = rawWidth && parseInt(rawWidth) > 200 ? rawWidth : "60vw";
    const savedH = rawHeight && parseInt(rawHeight) > 200 ? rawHeight : "80vh";
    this.modalEl.style.width = savedW;
    this.modalEl.style.height = savedH;
    this.modalEl.style.minWidth = "480px";
    this.modalEl.style.minHeight = "400px";
    this.modalEl.style.maxWidth = "95vw";
    this.modalEl.style.maxHeight = "95vh";
    this.modalEl.style.resize = "both";
    this.modalEl.style.overflow = "hidden";

    this.titleEl.setText("Export to PDF");
    const wrapper = this.contentEl.createDiv({ attr: { id: "better-export-pdf" } });

    const title = (this.file as TFile)?.basename ?? this.file?.name;

    this.previewDiv = wrapper.createDiv({ attr: { class: "pdf-preview" } }, async (el) => {
      el.empty();
      const resizeObserver = new ResizeObserver(() => {
        this.calcPageSize(el);
      });
      resizeObserver.observe(el);
      await this.appendWebviews(el);
      this.togglePrintSize();
    });

    // Draggable splitter between preview and settings panel
    const splitter = wrapper.createDiv({ attr: { class: "panel-splitter" } });

    const savedPanelWidth = this.plugin.settings.settingsPanelWidth ?? 320;
    const contentEl = wrapper.createDiv({ attr: { class: "setting-wrapper" } });
    contentEl.style.width = `${savedPanelWidth}px`;

    splitter.addEventListener("mousedown", (startEvent: MouseEvent) => {
      startEvent.preventDefault();
      const startX = startEvent.clientX;
      const startWidth = contentEl.offsetWidth;

      // Transparent overlay prevents the webview from swallowing mouse events during drag
      const dragOverlay = document.createElement("div");
      dragOverlay.style.cssText = "position:fixed;top:0;left:0;right:0;bottom:0;z-index:9999;cursor:col-resize;";
      document.body.appendChild(dragOverlay);

      const onMouseMove = (e: MouseEvent) => {
        const delta = startX - e.clientX;
        const newWidth = Math.max(200, Math.min(800, startWidth + delta));
        contentEl.style.width = `${newWidth}px`;
      };

      const onMouseUp = () => {
        dragOverlay.remove();
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
        this.plugin.settings.settingsPanelWidth = contentEl.offsetWidth;
        this.plugin.saveSettings();
      };

      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    });

    contentEl.addEventListener("keyup", (event) => {
      if (event.key === "Enter") {
        handleExport();
      }
    });
    this.generateForm(contentEl);

    const handleExport = async () => {
      this.plugin.settings.prevConfig = this.config;
      await this.plugin.saveSettings();
      if (this.config["pageSize"] == "Custom") {
        if (!isNumber(this.config["pageWidth"] ?? "") || !isNumber(this.config["pageHeight"] ?? "")) {
          alert("When the page size is Custom, the Width/Height cannot be empty.");
          return;
        }
      }

      if (this.multiplePdf) {
        const outputPath = await getOutputPath(title);
        console.log("output:", outputPath);
        if (outputPath) {
          await Promise.all(
            this.webviews.map(async (wb, i) => {
              await exportToPDF(
                `${outputPath}/${this.docs[i].file.basename}.pdf`,
                this.resolveExportConfig(i),
                wb,
                this.docs[i],
              );
            }),
          );
          this.close();
        }
      } else {
        const outputFile = await getOutputFile(title, this.plugin.settings.isTimestamp);
        if (outputFile) {
          await exportToPDF(outputFile, this.resolveExportConfig(0), this.webviews[0], this.docs[0]);
          this.close();
        }
      }
    };

    new Setting(contentEl).setHeading().addButton((button) => {
      button.setButtonText("Export").onClick(handleExport);
      button.setCta();
      fullWidthButton(button);
    });

    new Setting(contentEl).setHeading().addButton((button) => {
      button.setButtonText("Refresh").onClick(async () => {
        await this.appendWebviews(this.previewDiv);
      });
      fullWidthButton(button);
    });

    const debugEl = new Setting(contentEl).setHeading().addButton((button) => {
      button.setButtonText("Debug").onClick(async () => {
        this.preview?.openDevTools();
      });
      fullWidthButton(button);
    });
    debugEl.settingEl.hidden = !this.plugin.settings.debug;
  }

  private generateForm(contentEl: HTMLDivElement) {
    new Setting(contentEl).setName(this.i18n.exportDialog.filenameAsTitle).addToggle((toggle) =>
      toggle
        .setTooltip("Include file name as title")
        .setValue(this.config["showTitle"])
        .onChange(async (value) => {
          this.config["showTitle"] = value;
          this.webviews.forEach((wv, i) => {
            wv.executeJavaScript(`
              var _title = document.querySelector("h1.__title__");
              if (_title) {
              	_title.style.display = "${value ? "block" : "none"}";
              }
              `);
            const _title = this.docs[i]?.doc?.querySelector("h1.__title__") as HTMLHeadingElement;
            if (_title) {
              _title.style.display = value ? "block" : "none";
            }
          });
        }),
    );
    new Setting(contentEl).setName(this.i18n.exportDialog.includeComments).addToggle((toggle) =>
      toggle
        .setTooltip("Include %%comments%% in the exported PDF")
        .setValue(this.config["includeComments"] ?? false)
        .onChange(async (value) => {
          this.config["includeComments"] = value;
        }),
    );
    const pageSizes: (PageSizeType | "Custom")[] = [
      "A0",
      "A1",
      "A2",
      "A3",
      "A4",
      "A5",
      "A6",
      "Legal",
      "Letter",
      "Tabloid",
      "Ledger",
      "Custom",
    ];
    new Setting(contentEl).setName(this.i18n.exportDialog.pageSize).addDropdown((dropdown) => {
      dropdown
        .addOptions(Object.fromEntries(pageSizes.map((size) => [size, size])))
        .setValue(this.config.pageSize as string)
        .onChange(async (value: string) => {
          this.config["pageSize"] = value as PageSizeType;
          if (value == "Custom") {
            sizeEl.settingEl.hidden = false;
          } else {
            sizeEl.settingEl.hidden = true;
          }
          this.togglePrintSize();
          this.calcPageSize();
          await this.calcWebviewSize();
        });
    });

    const sizeEl = new Setting(contentEl)
      .setName("Width/Height")
      .addText((text) => {
        setInputWidth(text.inputEl);
        text
          .setPlaceholder("width")
          .setValue(this.config["pageWidth"] as string)
          .onChange(
            debounce(
              async (value) => {
                this.config["pageWidth"] = value;
                this.calcPageSize();
                await this.calcWebviewSize();
              },
              500,
              true,
            ),
          );
      })
      .addText((text) => {
        setInputWidth(text.inputEl);
        text
          .setPlaceholder("height")
          .setValue(this.config["pageHeight"] as string)
          .onChange((value) => {
            this.config["pageHeight"] = value;
          });
      });

    sizeEl.settingEl.hidden = this.config["pageSize"] !== "Custom";

    new Setting(contentEl)
      .setName(this.i18n.exportDialog.margin)
      .setDesc("The unit is millimeters.")
      .addDropdown((dropdown) => {
        dropdown
          .addOption("0", "None")
          .addOption("1", "Default")
          .addOption("2", "Small")
          .addOption("3", "Custom")
          .setValue(this.config["marginType"])
          .onChange(async (value: string) => {
            this.config["marginType"] = value;
            if (value == "3") {
              topEl.settingEl.hidden = false;
              btmEl.settingEl.hidden = false;
            } else {
              topEl.settingEl.hidden = true;
              btmEl.settingEl.hidden = true;
            }
          });
      });

    const topEl = new Setting(contentEl)
      .setName("Top/Bottom")
      .addText((text) => {
        setInputWidth(text.inputEl);
        text
          .setPlaceholder("margin top")
          .setValue(this.config["marginTop"] as string)
          .onChange((value) => {
            this.config["marginTop"] = value;
          });
      })
      .addText((text) => {
        setInputWidth(text.inputEl);
        text
          .setPlaceholder("margin bottom")
          .setValue(this.config["marginBottom"] as string)
          .onChange((value) => {
            this.config["marginBottom"] = value;
          });
      });
    topEl.settingEl.hidden = this.config["marginType"] != "3";
    const btmEl = new Setting(contentEl)
      .setName("Left/Right")
      .addText((text) => {
        setInputWidth(text.inputEl);
        text
          .setPlaceholder("margin left")
          .setValue(this.config["marginLeft"] as string)
          .onChange((value) => {
            this.config["marginLeft"] = value;
          });
      })
      .addText((text) => {
        setInputWidth(text.inputEl);
        text
          .setPlaceholder("margin right")
          .setValue(this.config["marginRight"] as string)
          .onChange((value) => {
            this.config["marginRight"] = value;
          });
      });
    btmEl.settingEl.hidden = this.config["marginType"] != "3";

    new Setting(contentEl).setName(this.i18n.exportDialog.downscalePercent).addSlider((slider) => {
      slider
        .setLimits(0, 200, 1)
        .setValue(this.config["scale"] as number)
        .onChange(async (value) => {
          this.config["scale"] = value;
          slider.showTooltip();
        });
    });
    new Setting(contentEl).setName(this.i18n.exportDialog.landscape).addToggle((toggle) =>
      toggle
        .setTooltip("landscape")
        .setValue(this.config["landscape"])
        .onChange(async (value) => {
          this.config["landscape"] = value;
        }),
    );

    new Setting(contentEl).setName(this.i18n.exportDialog.displayHeader).addToggle((toggle) =>
      toggle
        .setTooltip("Display header")
        .setValue(this.config["displayHeader"])
        .onChange(async (value) => {
          this.config["displayHeader"] = value;
        }),
    );

    new Setting(contentEl).setName(this.i18n.exportDialog.skipFirstPageHeader).addToggle((toggle) =>
      toggle
        .setTooltip("Hide header on the first page")
        .setValue(this.config["skipFirstPageHeader"] ?? false)
        .onChange(async (value) => {
          this.config["skipFirstPageHeader"] = value;
        }),
    );

    const htmlFiles = this.htmlFiles();
    const hasHtmlFiles = Object.keys(htmlFiles).length > 0;

    if (!hasHtmlFiles) {
      new Setting(contentEl)
        .setName(this.i18n.exportDialog.headerTemplate)
        .setDesc("Available: date, title, url, pageNumber, totalPages")
        .addTextArea((text) => {
          text.inputEl.setAttribute("style", "width: 100%; min-height: 60px; font-family: monospace; font-size: 11px;");
          text
            .setValue(this.config["headerTemplate"] ?? "")
            .onChange(async (value) => {
              this.config["headerTemplate"] = value;
            });
        });
    } else {
      new Setting(contentEl).setName("Header file").addDropdown((dropdown) => {
        dropdown
          .addOption("", "Not select")
          .addOptions(htmlFiles)
          .setValue(this.config["headerFile"] ?? "")
          .onChange(async (value: string) => {
            this.config["headerFile"] = value;
          });
      });
    }

    new Setting(contentEl).setName(this.i18n.exportDialog.displayFooter).addToggle((toggle) =>
      toggle
        .setTooltip("Display footer")
        .setValue(this.config["displayFooter"])
        .onChange(async (value) => {
          this.config["displayFooter"] = value;
        }),
    );

    if (!hasHtmlFiles) {
      new Setting(contentEl)
        .setName(this.i18n.exportDialog.footerTemplate)
        .setDesc("Available: date, title, url, pageNumber, totalPages")
        .addTextArea((text) => {
          text.inputEl.setAttribute("style", "width: 100%; min-height: 60px; font-family: monospace; font-size: 11px;");
          text
            .setValue(this.config["footerTemplate"] ?? "")
            .onChange(async (value) => {
              this.config["footerTemplate"] = value;
            });
        });
    } else {
      new Setting(contentEl).setName("Footer file").addDropdown((dropdown) => {
        dropdown
          .addOption("", "Not select")
          .addOptions(htmlFiles)
          .setValue(this.config["footerFile"] ?? "")
          .onChange(async (value: string) => {
            this.config["footerFile"] = value;
          });
      });
    }

    new Setting(contentEl).setName(this.i18n.exportDialog.openAfterExport).addToggle((toggle) =>
      toggle
        .setTooltip("Open the exported file after exporting.")
        .setValue(this.config["open"])
        .onChange(async (value) => {
          this.config["open"] = value;
        }),
    );

    const snippets = this.cssSnippets();

    if (Object.keys(snippets).length > 0 && this.plugin.settings.enabledCss) {
      new Setting(contentEl).setName(this.i18n.exportDialog.cssSnippets).addDropdown((dropdown) => {
        dropdown
          .addOption("0", "Not select")
          .addOptions(snippets)
          .setValue(this.config["cssSnippet"] as string)
          .onChange(async (value: string) => {
            this.config["cssSnippet"] = value;
            await this.appendWebviews(this.previewDiv, false);
          });
      });
    }
  }

  onClose() {
    // Save dialog dimensions so they're restored on next open
    if (this.modalEl.offsetWidth > 100 && this.modalEl.offsetHeight > 100) {
      this.plugin.settings.dialogWidth = `${this.modalEl.offsetWidth}px`;
      this.plugin.settings.dialogHeight = `${this.modalEl.offsetHeight}px`;
      this.plugin.saveSettings();
    }
    const { contentEl } = this;
    contentEl.empty();
    if (this.svelte) {
      unmount(this.svelte);
    }
  }

  cssSnippets(): Record<string, string> {
    // @ts-ignore
    const { snippets, enabledSnippets } = this.app?.customCss ?? {};
    // @ts-ignore
    const basePath = this.app.vault.adapter.basePath;
    return Object.fromEntries(
      snippets
        ?.filter((item: string) => !enabledSnippets.has(item))
        .map((name: string) => {
          const file = path.join(basePath, ".obsidian/snippets", name + ".css");
          return [file, name];
        }),
    );
  }

  htmlFiles(): Record<string, string> {
    // @ts-ignore
    const basePath = this.app.vault.adapter.basePath;
    const snippetsDir = path.join(basePath, ".obsidian/snippets");
    try {
      const files = readdirSync(snippetsDir);
      return Object.fromEntries(
        files
          .filter((f) => f.endsWith(".html"))
          .map((name) => [path.join(snippetsDir, name), name.replace(/\.html$/, "")]),
      );
    } catch {
      return {};
    }
  }

  resolveExportConfig(docIndex = 0): TConfig & BetterExportPdfPluginSettings {
    const config = { ...this.plugin.settings, ...this.config } as TConfig & BetterExportPdfPluginSettings;
    const frontMatter = this.docs[docIndex]?.frontMatter;
    if (!frontMatter) return config;
    // @ts-ignore
    const snippetsDir = path.join(this.app.vault.adapter.basePath, ".obsidian/snippets");
    if (frontMatter["header-file"]) {
      config.headerFile = path.join(snippetsDir, String(frontMatter["header-file"]));
    }
    if (frontMatter["footer-file"]) {
      config.footerFile = path.join(snippetsDir, String(frontMatter["footer-file"]));
    }
    return config;
  }
}
