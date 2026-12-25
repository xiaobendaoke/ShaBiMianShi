/**
 * @fileoverview 原生系统声音采集进程封装，负责启动采集组件、监控权限与设备状态，
 * 并将输出的 float32 PCM 流降采样后按固定帧回调。
 */

import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import fs from 'node:fs';
/** 管理原生系统音频采集子进程及其健康状态监控。 */
export class NativeSystemAudio {
  private child?: ChildProcessWithoutNullStreams;
  private monitor?:ReturnType<typeof setInterval>;
  private cancel?:()=>void;
  /**
   * 启动系统声音采集子进程并等待其输出 `READY` 信号。
   * @param executable 采集组件可执行文件路径（Windows 下也兼容带 shebang 的测试脚本）。
   * @param frame 每累计 1600 个降采样样本（约 100 ms）时触发的回调。
   * @param health 周期性上报帧数、有效值能量与有声状态。
   * @param failed 就绪后发生权限、设备或超时故障时的回调。
   */
  async start(executable:string,frame:(samples:Float32Array)=>void,health:(value:{frames:number;rms:number;state:string})=>void,failed:(message:string)=>void) {
    this.stop();if(!fs.existsSync(executable))throw Error('缺少系统声音采集组件，请使用最新完整安装包');
    let command=executable;let args:string[]=[];
    let isScriptFixture=false;
    if(process.platform==='win32'){
      try{
        // 读取文件头以识别测试脚本夹具，避免 Windows 下直接 spawn 脚本失败。
        const headBuf=Buffer.alloc(256);
        const fd=fs.openSync(executable,'r');
        try{fs.readSync(fd,headBuf,0,256,0);}finally{fs.closeSync(fd);}
        const head=headBuf.toString('utf8');
        if(head.startsWith('#!')){command=head.slice(2).split(/\r?\n/)[0].trim();args=[executable];isScriptFixture=true;}
      }catch{}
    }
    // 传递父进程 PID，便于原生采集程序在主进程异常退出时自行终止。
    if(!isScriptFixture&&process.platform==='win32')args=['--ppid',String(process.pid)];
    const child=spawn(command,args,{stdio:'pipe',windowsHide:true});this.child=child;
    let input=Buffer.alloc(0),sum=0,count=0,offset=0,output=new Float32Array(1600),frames=0,rms=0,lastFrame=Date.now(),lastSound=0;
    let ready=false,settled=false,diagnostic='',stderrBuffer='';let timeout:ReturnType<typeof setTimeout>;
    const permHint=process.platform==='darwin'?'请检查屏幕与系统音频录制权限后重试':'请检查系统播放设备与音频服务状态后重试';
    await new Promise<void>((resolve,reject)=>{
      this.cancel=()=>{if(!settled){settled=true;reject(Error('系统声音连接已取消'));}};
      const fail=(message:string)=>{if(this.child!==child)return;const wasSettled=settled;if(!settled){settled=true;reject(Error(message));}this.stop();if(wasSettled)failed(message);};
      // 按完整行解析 stderr 协议消息，避免管道分包导致 ERROR 错误码被截断。
      const handleStderrLine=(rawLine:string):boolean=>{
        const line=rawLine.replace(/\r$/,'');
        if(!line)return false;
        diagnostic=(diagnostic+line+'\n').slice(-2000);
        if(line.includes('ERROR:')){
          const code=line.match(/code=(-?\d+)/)?.[1];
          fail(line.includes('ERROR:permission')?'系统声音未获得屏幕与系统音频录制权限，请授权此应用并完整重启后重试':line.includes('ERROR:no_device')?'未检测到可用的扬声器或耳机播放设备，请连接音频输出设备后重试':line.includes('ERROR:pcm')?'系统声音PCM格式不兼容，采集已停止':line.includes('ERROR:stopped')?`系统声音音轨已结束${code?'（'+code+'）':''}，请重新开始`:`系统声音采集启动失败${code?'（'+code+'）':''}，${permHint}`);
          return true;
        }
        if(!ready&&line.includes('READY')){
          // 就绪瞬间刷新基准时间戳，避免用户处理系统权限弹窗耗时过长而在连上瞬间被 5 秒看门狗误杀。
          ready=true;lastFrame=Date.now();settled=true;clearTimeout(timeout);resolve();
          this.monitor=setInterval(()=>{
            if(this.child!==child)return;
            // 连续 5 秒未收到新 PCM 帧时主动判定采集停滞，防止静默卡死。
            if(Date.now()-lastFrame>5000){fail('系统音轨未持续提供PCM采样，请检查权限、设备和会议播放状态');return;}
            health({frames,rms,state:lastSound===0?'等待有效声音':Date.now()-lastSound>5000?'当前静音':'已收到声音'});
          },500);
        }
        return false;
      };
      // 20 秒内未收到 READY 视为超时，通常对应权限未授权或音频设备异常。
      timeout=setTimeout(()=>fail(`获取系统声音超时，${permHint}`),20000);
      child.once('error',()=>fail('无法启动系统声音采集组件'));
      // 监听 close 而非 exit，确保子进程退出前写入 stderr 的结构化错误码已完整排空。
      child.once('close',()=>fail(`系统声音采集已结束，${permHint}`));
      child.stderr.on('data',(data:Buffer)=>{
        if(this.child!==child)return;
        stderrBuffer+=data.toString('utf8');
        let nl=stderrBuffer.indexOf('\n');
        while(nl!==-1){
          const line=stderrBuffer.slice(0,nl);
          stderrBuffer=stderrBuffer.slice(nl+1);
          if(handleStderrLine(line))return;
          nl=stderrBuffer.indexOf('\n');
        }
        // 防止异常子进程持续输出无换行日志导致缓冲区无限增长。
        if(stderrBuffer.length>8192){stderrBuffer=stderrBuffer.slice(-2000);}
      });
      child.stderr.once('end',()=>{
        if(this.child!==child||!stderrBuffer)return;
        const tail=stderrBuffer;stderrBuffer='';
        handleStderrLine(tail);
      });
      child.stdout.on('data',(data:Buffer)=>{
        if(this.child!==child)return;
        // 仅消费完整的 4 字节 float32 样本，跨 chunk 尾字节留待下一包拼接。
        input=Buffer.concat([input,data]);const bytes=input.length-input.length%4;
        for(let i=0;i<bytes;i+=4){
          const value=input.readFloatLE(i);if(!Number.isFinite(value)){fail('系统声音返回了无效PCM采样');return;}
          sum+=value;count++;
          // 每 3 个样本做一次均值降采样（48 kHz -> 16 kHz）以适配语音识别输入。
          if(count===3){output[offset++]=sum/3;sum=0;count=0;}
          if(offset===1600){let energy=0;for(const sample of output)energy+=sample*sample;rms=Math.sqrt(energy/output.length);frames++;lastFrame=Date.now();if(rms>0.001)lastSound=Date.now();frame(output);output=new Float32Array(1600);offset=0;}
        }
        input=Buffer.from(input.subarray(bytes));
      });
    }).finally(()=>clearTimeout(timeout));
  }
  /** 停止系统声音采集并清理定时器、监听器和子进程。 */
  stop(){
    // 先置空引用再发终止信号，避免主动关闭触发的退出事件回调外部 failed。
    const child=this.child;this.child=undefined;this.cancel?.();this.cancel=undefined;clearInterval(this.monitor);this.monitor=undefined;
    if(child){
      child.stdout.removeAllListeners('data');
      child.stderr.removeAllListeners('data');
      child.stderr.removeAllListeners('end');
      // 主动销毁标准流管道，避免子进程退出阶段残留句柄泄漏。
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      child.kill('SIGTERM');
    }
  }
}
