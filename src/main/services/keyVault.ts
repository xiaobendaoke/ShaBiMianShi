/** @fileoverview API 密钥加密保险库，优先使用系统凭据存储并兼容 AES-256-GCM 降级。 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
interface SecureStorage {isEncryptionAvailable(): boolean; encryptString(text: string): Buffer; decryptString(data: Buffer): string;}
function readFileWithRetrySync(filePath: string): Buffer {
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return fs.readFileSync(filePath);
    } catch (error: any) {
      lastError = error;
      // 区分临时文件占用（如杀软扫描或系统索引器锁）与真正损坏，短暂退避重试。
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error?.code) || attempt === 5) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
  throw lastError;
}

function renameWithRetrySync(from: string, to: string) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error: any) {
      lastError = error;
      // Windows 下目标文件可能被杀软或索引器短暂占用，仅对可恢复错误执行退避重试。
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt === 5) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
  throw lastError;
}

/**
 * 加密保存与读取服务商 API 密钥。
 * 若现有密钥文件无法解密则进入 locked 状态并拒绝自动覆盖，避免跨环境迁移时误毁数据。
 */
export class KeyVault {
  private vaultPath: string;
  private masterKey: Buffer | null = null;
  private cache = new Map<string,string>();
  private state: 'ready'|'missing'|'locked' = 'missing';
  private format: 'system'|'aes' = 'aes';
  private digest: string | null = null;
  constructor(appDataDir: string, private injectedStorage?: SecureStorage) {
    this.vaultPath = path.join(appDataDir, 'vault.enc');
    this.load();
  }
  /**
   * 按需惰性派生并缓存降级 AES-256-GCM 主密钥，避免在系统 safeStorage 可用时每次启动执行同步 PBKDF2 阻塞。
   */
  private getMasterKey(): Buffer {
    if (!this.masterKey) {
      // 当系统 safeStorage 不可用时，使用与主机名及当前账户绑定的派生密钥作为降级方案。
      this.masterKey = crypto.pbkdf2Sync(
        `${os.hostname()}_${os.userInfo().username}_shabimianshi_standalone`,
        Buffer.from('f9a8d7e6c5b4a3928172635443210abc', 'hex'),
        100000,
        32,
        'sha256'
      );
    }
    return this.masterKey;
  }
  private storage(): SecureStorage | undefined {
    if(this.injectedStorage) return this.injectedStorage;
    try {return (typeof require === 'function' ? require('electron') : createRequire(import.meta.url)('electron')).safeStorage;} catch {return undefined;}
  }
  private hash(data: Buffer) {return crypto.createHash('sha256').update(data).digest('hex');}
  private load() {
    if(!fs.existsSync(this.vaultPath)) return;
    let raw: Buffer;
    try {
      raw = readFileWithRetrySync(this.vaultPath);
    } catch (error: any) {
      if (error?.code === 'ENOENT') return;
      // 重试后仍无法读取文件时进入 locked 写保护，防止误覆盖已有密钥库。
      this.state = 'locked';
      this.cache.clear();
      return;
    }
    try {
      this.digest=this.hash(raw);
      let text: string;
      if(raw.subarray(0,3).toString()==='SS:') {
        this.format='system';const storage=this.storage();
        if(!storage?.isEncryptionAvailable()) throw Error('system storage unavailable');
        text=storage.decryptString(raw.subarray(3));
      } else {
        this.format='aes';if(raw.length<28) throw Error('invalid vault');
        const cipher=crypto.createDecipheriv('aes-256-gcm',this.getMasterKey(),raw.subarray(0,12));cipher.setAuthTag(raw.subarray(12,28));
        text=Buffer.concat([cipher.update(raw.subarray(28)),cipher.final()]).toString('utf8');
      }
      const data=JSON.parse(text);
      if(!data||typeof data!=='object'||Array.isArray(data)||Object.values(data).some(v=>typeof v!=='string')) throw Error('invalid key map');
      this.cache=new Map(Object.entries(data));this.state='ready';
    } catch {this.state='locked';this.cache.clear();}
  }
  getHealth() {
    const credentialHint = process.platform === 'win32' ? 'Windows 当前系统登录账户凭据 (DPAPI)' : '原系统账户凭据或钥匙串';
    return {
      state: this.state,
      message: this.state === 'locked'
        ? `无法解密已有密钥（可能跨系统迁移了数据目录或更换了系统账户），已禁止自动覆盖。请使用${credentialHint}解锁后重启，或在顶部提示栏手动备份重置密钥库。`
        : undefined
    };
  }
  resetLockedVault(): { backupPath: string | null } {
    if (this.state !== 'locked') return { backupPath: null };
    let backupPath: string | null = null;
    if (fs.existsSync(this.vaultPath)) {
      backupPath = `${this.vaultPath}.locked.${Date.now()}.bak`;
      fs.copyFileSync(this.vaultPath, backupPath);
      try {
        // 收紧备份密文权限为仅当前用户可读写；Windows 不支持 POSIX 权限位时忽略异常。
        fs.chmodSync(backupPath, 0o600);
      } catch {}
      fs.rmSync(this.vaultPath, { force: true });
    }
    this.cache.clear();
    this.digest = null;
    this.state = 'missing';
    this.format = 'aes';
    return { backupPath };
  }
  private assertWritable() {if(this.state==='locked') throw Error(this.getHealth().message);}
  private save(next: Map<string,string>) {
    this.assertWritable();
    // 写入前校验磁盘摘要是否一致，防止多进程并发修改造成静默覆盖。
    const current=fs.existsSync(this.vaultPath)?this.hash(readFileWithRetrySync(this.vaultPath)):null;
    if(current!==this.digest) throw Error('密钥文件已被其他进程修改，未覆盖，请完整重启后再保存');
    const text=JSON.stringify(Object.fromEntries(next));const storage=this.storage();let data:Buffer;
    const canUseSystem = Boolean(storage?.isEncryptionAvailable());
    // 若系统凭据加密已恢复可用，降级 AES 密钥库在下次保存时自动升级迁移为 SS: 格式；原 SS: 格式永不静默降级。
    if(this.format==='system'||canUseSystem) {
      if(!canUseSystem) throw Error('系统加密存储不可用，未改写原密钥文件');
      data=Buffer.concat([Buffer.from('SS:'),storage!.encryptString(text)]);
    } else {
      const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',this.getMasterKey(),iv);
      const body=Buffer.concat([cipher.update(text,'utf8'),cipher.final()]);data=Buffer.concat([iv,cipher.getAuthTag(),body]);
    }
    fs.mkdirSync(path.dirname(this.vaultPath),{recursive:true});const temp=`${this.vaultPath}.${crypto.randomUUID()}.tmp`;
    // 以独占权限创建临时文件并 fsync 后再原子替换，避免进程崩溃留下半写密钥文件。
    try {const fd=fs.openSync(temp,'wx',0o600);try{fs.writeFileSync(fd,data);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}renameWithRetrySync(temp,this.vaultPath);}
    finally {fs.rmSync(temp,{force:true});}
    this.digest=this.hash(data);this.cache=next;this.state='ready';this.format=data.subarray(0,3).toString()==='SS:'?'system':'aes';
  }
  setKey(providerId:string,apiKey:string) {this.assertWritable();if(!apiKey?.trim())return;const next=new Map(this.cache);next.set(providerId,apiKey.trim());this.save(next);}
  getKey(providerId:string):string|null {if(this.state==='locked')throw Error(this.getHealth().message);return this.cache.get(providerId)||null;}
  hasKey(providerId:string) {return this.state!=='locked'&&!!this.cache.get(providerId)?.trim();}
  deleteKey(providerId:string) {this.assertWritable();if(!this.cache.has(providerId))return;const next=new Map(this.cache);next.delete(providerId);this.save(next);}
}
