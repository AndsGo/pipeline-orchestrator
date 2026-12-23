import fs from 'node:fs';
import path from 'node:path';
import type * as lark from '@larksuiteoapi/node-sdk';
import { colLetter, coverRange, diffRanges, IMAGE_PLACEHOLDER, linkifyCells, parseCsv, rectangular, sheetFileName, splitRows, toCsv, trimEmpty } from '../sheetCsv.js';

/**
 * 在线电子表格（会话产出的表格类文件不再来回传 xlsx，而是「机器人建表、人和会话都往同一张表里写」）。
 * 权限模型：表由应用创建（应用是 owner），共享设为组织内可编辑——人点链接就能改，不用逐张表加协作者；
 * 反过来让应用去改人建的表，每张都要人手动加应用为协作者，业务方一定会忘。
 * 需要的应用权限：drive:drive、docs:document:import、sheets:spreadsheet。
 */
export const MAX_EXPORT_SHEETS = 4;

export interface ExportDirOptions {
  /** 最多导出的工作表页数（超出时取首尾页，兼顾前置/后置新增快照页与初始页） */
  maxSheets?: number;
  /** 回填总页数与未导出的历史页标题 */
  onMeta?: (meta: { totalCount: number; skippedTitles: string[] }) => void;
}

export function selectSheetsForExport(sheets: Worksheet[], maxSheets?: number): { selected: Worksheet[]; skippedTitles: string[] } {
  if (!maxSheets || maxSheets <= 0 || sheets.length <= maxSheets) {
    return { selected: sheets, skippedTitles: [] };
  }
  const headCount = Math.ceil(maxSheets / 2);
  const tailCount = maxSheets - headCount;
  const keepIds = new Set<string>([
    ...sheets.slice(0, headCount).map((s) => s.id),
    ...sheets.slice(-tailCount).map((s) => s.id),
  ]);
  const selected = sheets.filter((s) => keepIds.has(s.id));
  const skippedTitles = sheets.filter((s) => !keepIds.has(s.id)).map((s) => s.title);
  return { selected, skippedTitles };
}

export interface SheetRef {
  token: string;
  url: string;
  /** 第一个工作表的 id（values 接口的 range 前缀） */
  sheetId: string;
  /** 表名（建附件夹时用） */
  title?: string;
}

/** SDK 对部分接口把 data 拆开直接返回（2026-09-10 实测 im.file.create），统一取法 */
const unwrap = <T>(res: unknown): T => {
  const r = res as { data?: T } & T;
  return (r?.data ?? r) as T;
};

/**
 * 写接口的业务错误是 HTTP 200 + code≠0，SDK 不抛：2026-09-14 真机——15,594 行一次 PUT 被 90202「validate RangeVal fail」拒绝，
 * 代码没看 code，页面空着却在群里报「已新增页」。所有写调用都过这一手
 */
const assertOk = (res: unknown, what: string): void => {
  const r = res as { code?: number; msg?: string } | undefined;
  if (r?.code) throw new Error(`${what} 失败：code=${r.code} ${r.msg ?? ''}`.trim());
};

export class SheetService {
  constructor(private client: lark.Client) {}

  /** 本地 csv/xlsx → 应用名下的在线电子表格；共享设为组织内可编辑；返回 token/url/首表 id */
  async importFile(file: string, title: string): Promise<SheetRef> {
    const ext = path.extname(file).slice(1).toLowerCase();
    if (ext !== 'csv' && ext !== 'xlsx') throw new Error(`不支持导入 .${ext}（只认 csv / xlsx）`);
    const size = fs.statSync(file).size;
    // 走「上传文件到云空间根目录」而不是「上传素材(ccm_import_open)」：后者在本租户恒 1061004 forbidden
    //（2026-09-10 实测，权限齐全时也如此）；导入任务同样接受文件接口的 token，导完把源文件删掉
    const root = await this.rootFolderToken();
    const up = unwrap<{ file_token?: string }>(
      await this.client.drive.file.uploadAll({
        data: { file_name: path.basename(file), parent_type: 'explorer', parent_node: root, size, file: fs.createReadStream(file) },
      }),
    );
    if (!up?.file_token) throw new Error('文件上传未返回 file_token');
    let token: string | undefined;
    let url: string | undefined;
    try {
      const task = unwrap<{ ticket?: string }>(
        await this.client.drive.importTask.create({
          data: { file_extension: ext, file_token: up.file_token, type: 'sheet', file_name: title, point: { mount_type: 1, mount_key: '' } },
        }),
      );
      if (!task?.ticket) throw new Error('导入任务未返回 ticket');
      for (let i = 0; i < 40 && !token; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const res = unwrap<{ result?: { job_status?: number; token?: string; url?: string; job_error_msg?: string } }>(
          await this.client.drive.importTask.get({ path: { ticket: task.ticket } }),
        );
        const r = res?.result;
        if (r?.job_status === 0) {
          token = r.token;
          url = r.url;
        } else if (r?.job_status !== undefined && r.job_status > 2) {
          throw new Error(`导入失败（status ${r.job_status}）：${r.job_error_msg ?? ''}`);
        }
      }
    } finally {
      // 源文件只是导入的中转，导完（或失败）就删，别在云空间根目录攒一堆 csv
      void this.client.request({ method: 'DELETE', url: `/open-apis/drive/v1/files/${up.file_token}`, params: { type: 'file' } }).catch(() => {});
    }
    if (!token || !url) throw new Error('导入超时（60s 未完成）');
    // 组织内可编辑：群里同事点链接即可改，不用逐人加协作者。失败不致命——链接仍可由 owner 手动共享
    try {
      await this.client.drive.permissionPublic.patch({
        path: { token },
        params: { type: 'sheet' },
        data: { external_access: false, link_share_entity: 'tenant_editable', comment_entity: 'anyone_can_view', share_entity: 'anyone' },
      });
    } catch (e) {
      console.warn(`[sheet] 设置链接共享失败（表已建好，需手动共享）：${(e as Error).message.slice(0, 160)}`);
    }
    return { token, url, sheetId: await this.firstSheetId(token), title };
  }

  private rootToken?: string;
  /** 应用云空间根目录（导入中转文件的落点） */
  private async rootFolderToken(): Promise<string> {
    if (this.rootToken) return this.rootToken;
    const res = unwrap<{ token?: string }>(await this.client.request({ method: 'GET', url: '/open-apis/drive/explorer/v2/root_folder/meta' }));
    if (!res?.token) throw new Error('查不到云空间根目录');
    return (this.rootToken = res.token);
  }

  private async firstSheetId(token: string): Promise<string> {
    const res = unwrap<{ sheets?: Array<{ sheet_id?: string }> }>(
      await this.client.request({ method: 'GET', url: `/open-apis/sheets/v3/spreadsheets/${token}/sheets/query` }),
    );
    const id = res?.sheets?.[0]?.sheet_id;
    if (!id) throw new Error('查不到工作表 id');
    return id;
  }

  /**
   * 附件夹：每张在线表配一个云空间文件夹（<表名>-附件，组织内可读），会话产出的图片传进去、表格单元格放链接——
   * 图片不再刷进群（2026-09-10 真机：一轮 30 张图发进话题，用户要求「追加到在线表格中即可」）
   */
  async ensureAssetsFolder(title: string): Promise<string> {
    const root = await this.rootFolderToken();
    const res = unwrap<{ token?: string }>(
      await this.client.request({ method: 'POST', url: '/open-apis/drive/v1/files/create_folder', data: { name: `${title}-附件`, folder_token: root } }),
    );
    if (!res?.token) throw new Error('建附件夹未返回 token');
    // 文件夹的公开权限接口对 folder 恒「field validation failed」（2026-09-10 实测三种字段组合），共享放到每个文件上做
    return res.token;
  }

  /** 上传一个附件到附件夹并设为组织内可读，返回可点开的链接 */
  async uploadAsset(folderToken: string, file: string): Promise<string> {
    const up = unwrap<{ file_token?: string; url?: string }>(
      await this.client.drive.file.uploadAll({
        data: { file_name: path.basename(file), parent_type: 'explorer', parent_node: folderToken, size: fs.statSync(file).size, file: fs.createReadStream(file) },
      }),
    );
    if (!up?.file_token) throw new Error(`上传 ${path.basename(file)} 未返回 file_token`);
    try {
      await this.client.drive.permissionPublic.patch({
        path: { token: up.file_token },
        params: { type: 'file' },
        data: { external_access: false, link_share_entity: 'tenant_readable', share_entity: 'anyone' },
      });
    } catch (e) {
      console.warn(`[sheet] 附件共享设置失败 ${path.basename(file)}（已上传，链接可能打不开）：${(e as Error).message.slice(0, 120)}`);
    }
    return up.url ?? `https://open.feishu.cn/open-apis/drive/v1/files/${up.file_token}`;
  }

  /** 全部工作表（导入的 xlsx 常有多个 sheet 页；2026-09-10 首个真机文件就有 3 页） */
  async listSheets(ref: SheetRef): Promise<Worksheet[]> {
    const res = unwrap<{ sheets?: Array<{ sheet_id?: string; title?: string; grid_properties?: { row_count?: number; column_count?: number } }> }>(
      await this.client.request({ method: 'GET', url: `/open-apis/sheets/v3/spreadsheets/${ref.token}/sheets/query` }),
    );
    return (res?.sheets ?? [])
      .filter((s) => s.sheet_id)
      .map((s) => ({ id: s.sheet_id!, title: s.title ?? s.sheet_id!, rows: s.grid_properties?.row_count ?? 0, cols: s.grid_properties?.column_count ?? 0 }));
  }

  /** 读一张工作表（按网格实际大小；values 接口对超大范围静默返回空）；去掉尾部空行空列 */
  async readAll(ref: SheetRef, ws?: Worksheet): Promise<string[][]> {
    const sheet = ws ?? (await this.listSheets(ref)).find((s) => s.id === ref.sheetId);
    if (!sheet || !sheet.rows || !sheet.cols) return [];
    const res = unwrap<{ valueRange?: { values?: unknown[][] } }>(
      await this.client.request({
        method: 'GET',
        url: `/open-apis/sheets/v2/spreadsheets/${ref.token}/values/${sheet.id}!A1:${colLetter(sheet.cols)}${sheet.rows}`,
        params: { valueRenderOption: 'ToString' },
      }),
    );
    const values = res?.valueRange?.values ?? [];
    // 嵌图格读出来是对象/数组（ToString 下为 [{type:'embed-image'}]），统一成占位；写回时占位未变就不碰那格
    const cellText = (c: unknown): string => (c === null || c === undefined ? '' : typeof c === 'object' ? IMAGE_PLACEHOLDER : String(c));
    return trimEmpty(values.map((r) => r.map(cellText)));
  }

  /** 差量写回：只写改动的格子（见 sheetCsv.diffRanges），每次最多 100 段 */
  async writeDiff(ref: SheetRef, sheetId: string, rows: string[][], oldRows: string[][]): Promise<number> {
    // 一整列改动可能连成几千行的一段：先按 4000 行切，再每 100 段一批
    const segs = diffRanges(rectangular(rows), oldRows)
      .flatMap((s) => splitRows(s))
      .map((s) => ({ range: `${sheetId}!${s.range}`, values: s.values }));
    for (let i = 0; i < segs.length; i += 100) {
      assertOk(
        await this.client.request({
          method: 'POST',
          url: `/open-apis/sheets/v2/spreadsheets/${ref.token}/values_batch_update`,
          data: { valueRanges: segs.slice(i, i + 100) },
        }),
        `批量写入（第 ${i / 100 + 1} 批）`,
      );
    }
    return segs.length;
  }

  /**
   * 把整格等于图片文件名的单元格换成嵌入图片（values_image，一格一次调用）。
   * 返回嵌成功的文件名；失败的留着文件名不动（随后走链接兜底）
   */
  async embedImages(ref: SheetRef, sheetId: string, rows: string[][], assetsDir: string, names: Set<string>): Promise<Set<string>> {
    const done = new Set<string>();
    let tried = 0;
    for (let r = 0; r < rows.length; r++) {
      for (let c = 0; c < rows[r].length; c++) {
        const name = rows[r][c].trim();
        if (!names.has(name)) continue;
        const file = path.join(assetsDir, name);
        if (!fs.existsSync(file)) continue;
        // 单张 >5MB 不嵌（base64 后请求体太大），留文件名走附件兜底
        if (fs.statSync(file).size > 5 * 1024 * 1024) {
          console.warn(`[sheet] 跳过嵌图 ${name}：超过 5MB`);
          continue;
        }
        // 进度与内存留痕：2026-09-10 一轮 282 张嵌图期间 daemon 无声退出、无任何报错，下次要看得见走到哪
        if (++tried % 25 === 1) console.log(`[sheet] 嵌图进度 ${tried}/${names.size}，rss ${Math.round(process.memoryUsage().rss / 1048576)}MB`);
        try {
          await this.client.request({
            method: 'POST',
            url: `/open-apis/sheets/v2/spreadsheets/${ref.token}/values_image`,
            data: { range: `${sheetId}!${colLetter(c + 1)}${r + 1}:${colLetter(c + 1)}${r + 1}`, image: fs.readFileSync(file).toString('base64'), name },
          });
          done.add(name);
        } catch (e) {
          console.warn(`[sheet] 嵌图失败 ${name} @${colLetter(c + 1)}${r + 1}：${(e as Error).message.slice(0, 120)}`);
        }
      }
    }
    return done;
  }

  /** 用 rows 覆盖某工作表（旧内容多出来的格子写空清掉） */
  async writeAll(ref: SheetRef, rows: string[][], oldRows: string[][], sheetId = ref.sheetId): Promise<void> {
    // 单次写入上限 5000 行，按块顺序写；超出工作表现有行数的部分飞书会自动扩表（实测 200 行的新页写 300 行成功）
    for (const seg of splitRows(coverRange(rectangular(rows), oldRows))) {
      assertOk(
        await this.client.request({
          method: 'PUT',
          url: `/open-apis/sheets/v2/spreadsheets/${ref.token}/values`,
          data: { valueRange: { range: `${sheetId}!${seg.range}`, values: seg.values } },
        }),
        `写入 ${seg.range}`,
      );
    }
  }

  /** 新增一个工作表，返回其 id */
  async addSheet(ref: SheetRef, title: string): Promise<string> {
    const res = unwrap<{ replies?: Array<{ addSheet?: { properties?: { sheetId?: string } } }> }>(
      await this.client.request({
        method: 'POST',
        url: `/open-apis/sheets/v2/spreadsheets/${ref.token}/sheets_batch_update`,
        data: { requests: [{ addSheet: { properties: { title } } }] },
      }),
    );
    const id = res?.replies?.[0]?.addSheet?.properties?.sheetId;
    if (!id) throw new Error(`新增工作表「${title}」未返回 id`);
    return id;
  }

  /**
   * 整本表 → 目录下每页一个 csv（文件名 = 工作表标题），给会话读。
   * 返回 {文件名 → csv 内容}，供事后比对会话改了哪几页
   */
  async exportDir(ref: SheetRef, dir: string, opts?: ExportDirOptions): Promise<Record<string, string>> {
    fs.mkdirSync(dir, { recursive: true });
    const out: Record<string, string> = {};
    const all = await this.listSheets(ref);
    const { selected, skippedTitles } = selectSheetsForExport(all, opts?.maxSheets);
    opts?.onMeta?.({ totalCount: all.length, skippedTitles });
    for (const ws of selected) {
      const name = sheetFileName(ws.title);
      const csv = toCsv(await this.readAll(ref, ws));
      fs.writeFileSync(path.join(dir, name), csv, 'utf-8');
      out[name] = csv;
    }
    return out;
  }

  /**
   * 把 assets/ 里的附件上传到附件夹，并把各 csv 里的文件名替换成链接。返回 {文件名 → 链接}。
   * 单个上传失败跳过（文件名留在表里，附件本身随后按普通出件箱附件发出）
   */
  async uploadAssetsAndLinkify(sheetDir: string, folderToken: string, only?: Set<string>): Promise<{ links: Record<string, string>; failed: string[] }> {
    const assetsDir = path.join(sheetDir, 'assets');
    const links: Record<string, string> = {};
    const failed: string[] = [];
    if (!fs.existsSync(assetsDir)) return { links, failed };
    for (const name of fs.readdirSync(assetsDir).sort()) {
      const f = path.join(assetsDir, name);
      if (!fs.statSync(f).isFile() || (only && !only.has(name))) continue;
      try {
        links[name] = await this.uploadAsset(folderToken, f);
      } catch (e) {
        console.warn(`[sheet] 附件上传失败 ${name}：${(e as Error).message.slice(0, 120)}`);
        failed.push(name);
      }
    }
    if (Object.keys(links).length) {
      for (const csvName of fs.readdirSync(sheetDir).filter((n) => n.toLowerCase().endsWith('.csv'))) {
        const p = path.join(sheetDir, csvName);
        const rows = parseCsv(fs.readFileSync(p, 'utf-8'));
        const linked = linkifyCells(rows, links);
        if (JSON.stringify(linked) !== JSON.stringify(rows)) fs.writeFileSync(p, toCsv(linked), 'utf-8');
      }
    }
    return { links, failed };
  }

  /**
   * 目录 → 整本表：改过的页覆盖写回，新出现的 csv 新建工作表；目录里没有的页不动（会话没提到 ≠ 要删）。
   * 返回写回/新建的页名
   */
  async importDir(
    ref: SheetRef,
    dir: string,
    before: Record<string, string>,
    /** 要嵌进单元格的图片（整格等于文件名的那些），文件在 dir/assets/ */
    embed: Set<string> = new Set(),
  ): Promise<{ updated: string[]; added: string[]; embedded: Set<string> }> {
    const updated: string[] = [];
    const added: string[] = [];
    const embedded = new Set<string>();
    if (!fs.existsSync(dir)) return { updated, added, embedded };
    const sheets = await this.listSheets(ref);
    const assetsDir = path.join(dir, 'assets');
    for (const name of fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.csv')).sort()) {
      const csv = fs.readFileSync(path.join(dir, name), 'utf-8');
      if (before[name] !== undefined && before[name] === csv) continue; // 没改
      const rows = parseCsv(csv);
      const ws = sheets.find((s) => sheetFileName(s.title) === name);
      let sheetId: string;
      if (ws) {
        // 差量写：没改的格子——尤其已嵌的图片——不碰
        await this.writeDiff(ref, ws.id, rows, await this.readAll(ref, ws));
        sheetId = ws.id;
        updated.push(ws.title);
      } else {
        const title = name.replace(/\.csv$/i, '');
        sheetId = await this.addSheet(ref, title);
        await this.writeAll(ref, rows, [], sheetId);
        added.push(title);
      }
      if (embed.size) for (const n of await this.embedImages(ref, sheetId, rows, assetsDir, embed)) embedded.add(n);
    }
    return { updated, added, embedded };
  }
}

export interface Worksheet {
  id: string;
  title: string;
  rows: number;
  cols: number;
}
