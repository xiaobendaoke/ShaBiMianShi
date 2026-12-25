/** @fileoverview 运行时构建标识、协议版本及主进程/预加载脚本一致性校验。 */

declare const __INTERVIEW_BUILD_ID__: string;
/** 当前构建唯一标识；开发模式未注入宏时回退为 'development'。 */
export const BUILD_ID = typeof __INTERVIEW_BUILD_ID__ === 'string' ? __INTERVIEW_BUILD_ID__ : 'development';
/** 主进程与预加载脚本之间的 IPC 契约版本号。 */
export const IPC_VERSION = 2;
/** 本地 SQLite 数据库结构版本号。 */
export const SCHEMA_VERSION = 2;
/** 主进程对外上报的运行时自检信息。 */
export interface RuntimeInfo {buildId:string;preloadBuildId?:string;ipcVersion:number;startedAt:number;pid:number;dataDirectory:string;schemaVersion:number;ready:boolean;capabilities:string[];keyHealth:{state:string;message?:string};}
/**
 * 检查主进程与预加载脚本是否处于一致且就绪的构建与协议版本，防止热更新或旧实例残留导致 IPC 失配。
 *
 * @param main 主进程上报的运行时信息。
 * @param preload 预加载脚本携带的构建标识与 IPC 版本。
 * @returns 若存在未就绪或版本不匹配则返回 true。
 */
export function runtimeMismatch(main:RuntimeInfo,preload:{buildId:string;ipcVersion:number}) {
  return !main.ready||main.buildId!==BUILD_ID||preload.buildId!==BUILD_ID||main.ipcVersion!==IPC_VERSION||preload.ipcVersion!==IPC_VERSION||main.schemaVersion!==SCHEMA_VERSION;
}
