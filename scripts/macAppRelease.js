/** @fileoverview macOS 应用发布辅助模块，负责退出检测与单路径原子替换。 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';

/**
 * 断言目标 macOS 应用包当前未在运行，避免覆盖正在使用的二进制与资源。
 *
 * @param appPath 目标 .app 应用包路径。
 * @param listProcesses 可选的进程列表查询函数，便于测试注入。
 */
export function assertAppStopped(appPath, listProcesses=()=>execFileSync('/bin/ps',['-axo','pid=,command='],{encoding:'utf8'})) {
  let processes;
  try {processes=listProcesses();} catch {throw Error('无法确认应用是否运行，未更新应用。请在可检查进程的终端中打包。');}
  const prefix=path.resolve(appPath).replace(/\\/g,'/')+'/Contents/MacOS/';
  const running=processes.split(/\r?\n/).filter(line=>line.replace(/\\/g,'/').includes(prefix));
  if(running.length)throw Error('新版应用仍在运行，请先从应用菜单完整退出，再执行 npm run pack。未覆盖应用资源。');
}

/**
 * 将已构建的暂存应用原子替换到固定安装路径，旧构建移入废纸篓以便恢复，
 * 不触碰用户配置、钥匙串项与 Application Support 数据。
 *
 * @param staging 暂存 .app 目录路径。
 * @param target 最终安装 .app 目标路径。
 * @param options 可选的废纸篓目录与进程查询函数覆盖项。
 * @returns 若存在旧构建，返回其移入废纸篓后的路径；否则返回 undefined。
 */
export function publishSingleApp(staging,target,{trashDirectory=path.join(os.homedir(),'.Trash'),listProcesses}={}) {
  assertAppStopped(target,listProcesses);
  if(!fs.statSync(staging).isDirectory())throw Error('打包暂存目录无效');
  fs.mkdirSync(path.dirname(target),{recursive:true});
  let previous;
  if(fs.existsSync(target)) {
    if(fs.lstatSync(target).isSymbolicLink())throw Error('应用安装位置不能是符号链接，请先检查安装路径');
    fs.mkdirSync(trashDirectory,{recursive:true});
    previous=path.join(trashDirectory,`傻逼面试-旧构建-${Date.now()}-${crypto.randomUUID().slice(0,8)}.app`);
    fs.renameSync(target,previous);
  }
  try {fs.renameSync(staging,target);}
  catch(error){if(previous)fs.renameSync(previous,target);throw error;}
  return previous;
}
