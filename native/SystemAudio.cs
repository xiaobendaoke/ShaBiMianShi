// Windows 系统音频回环（WASAPI loopback）采集辅助进程。
// 输出协议：stdout 持续输出 48 kHz 单声道 32-bit IEEE float 裸 PCM；stderr 输出 READY 或 ERROR:... 行。
// 退出码约定：0=正常结束/父进程退出/管道关闭，1=初始化或采集异常，3=默认设备切换或异常断开且重试失败。
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace ShaBiMianShiNative
{
    /// <summary>
    /// Windows 多媒体设备枚举器的 COM 协类（CLSID_MMDeviceEnumerator）。
    /// </summary>
    [ComImport]
    [Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    internal class MMDeviceEnumeratorComObject { }

    /// <summary>
    /// 用于枚举及获取默认音频渲染端点的 COM 接口。
    /// </summary>
    [ComImport]
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceEnumerator
    {
        [PreserveSig]
        int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
        [PreserveSig]
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
        [PreserveSig]
        int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
        [PreserveSig]
        int RegisterEndpointNotificationCallback(IntPtr pClient);
        [PreserveSig]
        int UnregisterEndpointNotificationCallback(IntPtr pClient);
    }

    /// <summary>
    /// 表示单个音频端点设备并用于激活 IAudioClient 的 COM 接口。
    /// </summary>
    [ComImport]
    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDevice
    {
        [PreserveSig]
        int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
        [PreserveSig]
        int OpenPropertyStore(int stgmAccess, out IntPtr ppProperties);
        [PreserveSig]
        int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
        [PreserveSig]
        int GetState(out int pdwState);
    }

    /// <summary>
    /// WASAPI 音频客户端接口，负责初始化 loopback 流、获取混音格式及启停采集。
    /// </summary>
    [ComImport]
    [Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioClient
    {
        [PreserveSig]
        int Initialize(int ShareMode, uint StreamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr AudioSessionGuid);
        [PreserveSig]
        int GetBufferSize(out uint pNumBufferFrames);
        [PreserveSig]
        int GetStreamLatency(out long phnsLatency);
        [PreserveSig]
        int GetCurrentPadding(out uint pNumPaddingFrames);
        [PreserveSig]
        int IsFormatSupported(int ShareMode, IntPtr pFormat, out IntPtr ppClosestMatch);
        [PreserveSig]
        int GetMixFormat(out IntPtr ppDeviceFormat);
        [PreserveSig]
        int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
        [PreserveSig]
        int Start();
        [PreserveSig]
        int Stop();
        [PreserveSig]
        int Reset();
        [PreserveSig]
        int SetEventHandle(IntPtr eventHandle);
        [PreserveSig]
        int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    }

    /// <summary>
    /// WASAPI 采集服务接口，用于按数据包读取并释放音频缓冲帧。
    /// </summary>
    [ComImport]
    [Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioCaptureClient
    {
        [PreserveSig]
        int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
        [PreserveSig]
        int ReleaseBuffer(uint NumFramesRead);
        [PreserveSig]
        int GetNextPacketSize(out uint pNumFramesInNextPacket);
    }

    /// <summary>
    /// 对应 Windows 非托管 WAVEFORMATEX 结构的紧凑布局定义。
    /// </summary>
    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    internal struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    /// <summary>
    /// 封装单次 loopback 采集会话的 COM 对象引用及实际协商的 PCM 格式参数。
    /// </summary>
    internal sealed class LoopbackSession : IDisposable
    {
        public IMMDevice Device;
        public IAudioClient Client;
        public IAudioCaptureClient Capture;
        public string DeviceId;
        public int Channels;
        public int SampleRate;
        public int BitsPerSample;
        public bool IsFloat;
        public bool Direct48kMonoFloat;

        /// <summary>
        /// 停止音频流并按顺序释放所有持有的 COM 对象。
        /// </summary>
        public void Dispose()
        {
            if (Client != null)
            {
                try { Client.Stop(); } catch { }
                Marshal.ReleaseComObject(Client);
                Client = null;
            }
            if (Capture != null)
            {
                Marshal.ReleaseComObject(Capture);
                Capture = null;
            }
            if (Device != null)
            {
                Marshal.ReleaseComObject(Device);
                Device = null;
            }
        }
    }

    /// <summary>
    /// 原生音频采集进程入口，负责设备打开、断流重连、父进程存活检测与 PCM 统一格式输出。
    /// </summary>
    internal static class Program
    {
        private const int ERender = 0;
        private const int EConsole = 0;
        private const int ClsCtxAll = 23;
        private const uint StreamFlagsLoopback = 0x00020000u;
        private const uint StreamFlagsAutoConvertPcm = 0x80000000u;
        private const uint StreamFlagsSrcDefaultQuality = 0x08000000u;
        private const uint BufferFlagSilent = 0x00000002u;
        private const int TargetSampleRate = 48000;
        private const int SilenceFrames40Ms = 1920; // 48 kHz 下 40 ms 对应的静音帧数。

        private static readonly Guid IidAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
        private static readonly Guid IidAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
        private static readonly Guid SubTypeIeeeFloat = new Guid("00000003-0000-0010-8000-00aa00389b71");
        private static readonly Guid SubTypePcm = new Guid("00000001-0000-0010-8000-00aa00389b71");

        /// <summary>
        /// 主循环：初始化默认渲染设备回环采集，周期监测父进程与默认设备切换，并持续写出 PCM 数据。
        /// </summary>
        [STAThread]
        private static int Main(string[] args)
        {
            int parentPid = ParseParentPid(args);
            Process parentProcess = null;
            if (parentPid > 0)
            {
                try { parentProcess = Process.GetProcessById(parentPid); }
                catch { return 0; }
            }

            IMMDeviceEnumerator enumerator = null;
            LoopbackSession session = null;
            try
            {
                enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
                int initHr;
                session = OpenLoopbackSession(enumerator, out initHr);
                if (session == null)
                {
                    if (initHr == -2)
                    {
                        return 1;
                    }
                    if (initHr == unchecked((int)0x80070490))
                    {
                        WriteError("ERROR:no_device code=" + initHr);
                        return 1;
                    }
                    WriteError("ERROR:capture code=" + initHr);
                    return 1;
                }

                Stream stdout = Console.OpenStandardOutput();
                Console.Error.Write("READY\n");
                Console.Error.Flush();

                byte[] silenceBytes = new byte[SilenceFrames40Ms * 4];
                byte[] outBuffer = new byte[TargetSampleRate * 4];
                float[] monoScratch = new float[TargetSampleRate];
                double resamplePos = 0.0;

                Stopwatch silenceWatch = Stopwatch.StartNew();
                Stopwatch parentWatch = Stopwatch.StartNew();
                Stopwatch deviceWatch = Stopwatch.StartNew();

                while (true)
                {
                    if (parentProcess != null && parentWatch.ElapsedMilliseconds >= 500)
                    {
                        parentWatch.Restart();
                        bool exited = false;
                        try { exited = parentProcess.HasExited; } catch { exited = true; }
                        if (exited) return 0;
                    }

                    // 每 1.5 秒检查一次系统默认输出设备是否切换，切换时无缝重建采集会话。
                    if (deviceWatch.ElapsedMilliseconds >= 1500)
                    {
                        deviceWatch.Restart();
                        IMMDevice currentDefault;
                        if (enumerator.GetDefaultAudioEndpoint(ERender, EConsole, out currentDefault) == 0 && currentDefault != null)
                        {
                            string currentId = null;
                            try { currentDefault.GetId(out currentId); }
                            finally { Marshal.ReleaseComObject(currentDefault); }

                            if (!string.IsNullOrEmpty(currentId) && currentId != session.DeviceId)
                            {
                                session.Dispose();
                                int reopenHr;
                                session = OpenLoopbackSession(enumerator, out reopenHr);
                                if (session == null)
                                {
                                    if (reopenHr == -2) return 1;
                                    WriteError("ERROR:stopped code=" + reopenHr);
                                    return 3;
                                }
                                resamplePos = 0.0;
                            }
                        }
                    }

                    uint packetSize;
                    int hr = session.Capture.GetNextPacketSize(out packetSize);
                    if (hr != 0)
                    {
                        session.Dispose();
                        session = TryReopenWithRetry(enumerator, out hr);
                        if (session == null)
                        {
                            if (hr == -2) return 1;
                            WriteError("ERROR:stopped code=" + hr);
                            return 3;
                        }
                        resamplePos = 0.0;
                        continue;
                    }

                    bool wroteAny = false;
                    while (packetSize > 0)
                    {
                        IntPtr dataPtr;
                        uint numFrames;
                        uint flags;
                        ulong devPos;
                        ulong qpcPos;
                        hr = session.Capture.GetBuffer(out dataPtr, out numFrames, out flags, out devPos, out qpcPos);
                        if (hr != 0) break;

                        try
                        {
                            if (numFrames > 0)
                            {
                                bool isSilent = (flags & BufferFlagSilent) != 0 || dataPtr == IntPtr.Zero;
                                WriteFrames(stdout, session, dataPtr, (int)numFrames, isSilent, ref outBuffer, ref monoScratch, ref resamplePos);
                                wroteAny = true;
                            }
                        }
                        finally
                        {
                            session.Capture.ReleaseBuffer(numFrames);
                        }

                        hr = session.Capture.GetNextPacketSize(out packetSize);
                        if (hr != 0) break;
                    }

                    if (wroteAny)
                    {
                        stdout.Flush();
                        silenceWatch.Restart();
                    }
                    else
                    {
                        // 超过 40 ms 无音频包时主动补写静音帧，避免下游流水线因无输入而阻塞或断流。
                        if (silenceWatch.ElapsedMilliseconds >= 40)
                        {
                            stdout.Write(silenceBytes, 0, silenceBytes.Length);
                            stdout.Flush();
                            silenceWatch.Restart();
                        }
                        Thread.Sleep(10);
                    }
                }
            }
            catch (IOException)
            {
                // 父进程已关闭 stdout 管道，按正常退出处理。
                return 0;
            }
            catch (Exception ex)
            {
                WriteError("ERROR:capture code=" + ex.HResult);
                return 1;
            }
            finally
            {
                if (session != null) session.Dispose();
                if (enumerator != null) Marshal.ReleaseComObject(enumerator);
            }
        }

        /// <summary>
        /// 在采集会话异常中断后最多重试 3 次（每次间隔 150 ms）重新打开默认回环设备。
        /// </summary>
        private static LoopbackSession TryReopenWithRetry(IMMDeviceEnumerator enumerator, out int lastHr)
        {
            lastHr = -1;
            for (int i = 0; i < 3; i++)
            {
                Thread.Sleep(150);
                LoopbackSession reopened = OpenLoopbackSession(enumerator, out lastHr);
                if (reopened != null) return reopened;
                if (lastHr == -2) return null;
            }
            return null;
        }

        /// <summary>
        /// 获取默认控制台渲染端点并初始化 loopback 采集会话；优先请求系统自动转换为 48 kHz 单声道 32-bit float。
        /// </summary>
        private static LoopbackSession OpenLoopbackSession(IMMDeviceEnumerator enumerator, out int hr)
        {
            IMMDevice device;
            hr = enumerator.GetDefaultAudioEndpoint(ERender, EConsole, out device);
            if (hr != 0 || device == null) return null;

            LoopbackSession session = new LoopbackSession();
            session.Device = device;
            bool succeeded = false;
            try
            {
                string deviceId = "";
                try { device.GetId(out deviceId); } catch { }
                session.DeviceId = deviceId;

                object clientObj;
                Guid iidClient = IidAudioClient;
                hr = device.Activate(ref iidClient, ClsCtxAll, IntPtr.Zero, out clientObj);
                if (hr != 0 || clientObj == null)
                {
                    session.Dispose();
                    return null;
                }

                IAudioClient client = clientObj as IAudioClient;
                if (client == null)
                {
                    Marshal.ReleaseComObject(clientObj);
                    session.Dispose();
                    hr = unchecked((int)0x80004002);
                    return null;
                }
                session.Client = client;

                // 优先路径：请求 Windows 音频引擎直接输出 48 kHz 单声道 32-bit float 数据。
                WAVEFORMATEX preferred = new WAVEFORMATEX();
                preferred.wFormatTag = 3; // WAVE_FORMAT_IEEE_FLOAT 浮点格式标记。
                preferred.nChannels = 1;
                preferred.nSamplesPerSec = TargetSampleRate;
                preferred.wBitsPerSample = 32;
                preferred.nBlockAlign = 4;
                preferred.nAvgBytesPerSec = TargetSampleRate * 4u;
                preferred.cbSize = 0;

                IntPtr preferredPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WAVEFORMATEX)));
                try
                {
                    Marshal.StructureToPtr(preferred, preferredPtr, false);
                    hr = client.Initialize(
                        0,
                        StreamFlagsLoopback | StreamFlagsAutoConvertPcm | StreamFlagsSrcDefaultQuality,
                        1000000L, // 100 ms 缓冲时长（单位：100 ns）。
                        0,
                        preferredPtr,
                        IntPtr.Zero
                    );
                }
                finally
                {
                    Marshal.FreeCoTaskMem(preferredPtr);
                }

                if (hr == 0)
                {
                    session.Channels = 1;
                    session.SampleRate = TargetSampleRate;
                    session.BitsPerSample = 32;
                    session.IsFloat = true;
                    session.Direct48kMonoFloat = true;
                }
                else
                {
                    IntPtr mixPtr;
                    hr = client.GetMixFormat(out mixPtr);
                    if (hr != 0 || mixPtr == IntPtr.Zero)
                    {
                        session.Dispose();
                        return null;
                    }
                    try
                    {
                        WAVEFORMATEX mix = (WAVEFORMATEX)Marshal.PtrToStructure(mixPtr, typeof(WAVEFORMATEX));
                        bool isFloat = mix.wFormatTag == 3;
                        bool isPcm = mix.wFormatTag == 1;
                        // 处理 WAVE_FORMAT_EXTENSIBLE（0xFFFE）：从偏移 24 字节处读取 SubFormat GUID 区分浮点与整数 PCM。
                        if (mix.wFormatTag == 0xFFFE && mix.cbSize >= 22)
                        {
                            byte[] guidBytes = new byte[16];
                            Marshal.Copy(IntPtr.Add(mixPtr, 24), guidBytes, 0, 16);
                            Guid subFormat = new Guid(guidBytes);
                            isFloat = subFormat == SubTypeIeeeFloat;
                            isPcm = subFormat == SubTypePcm;
                        }
                        bool supportedFormat = (isFloat && mix.wBitsPerSample == 32) ||
                            (isPcm && (mix.wBitsPerSample == 16 || mix.wBitsPerSample == 24 || mix.wBitsPerSample == 32));
                        if (!supportedFormat || mix.nChannels < 1 || mix.nSamplesPerSec < 8000)
                        {
                            WriteError("ERROR:pcm channels=" + mix.nChannels + " bits=" + mix.wBitsPerSample + " rate=" + mix.nSamplesPerSec);
                            session.Dispose();
                            hr = -2;
                            return null;
                        }

                        hr = client.Initialize(0, StreamFlagsLoopback, 1000000L, 0, mixPtr, IntPtr.Zero);
                        if (hr != 0)
                        {
                            session.Dispose();
                            return null;
                        }
                        session.Channels = mix.nChannels;
                        session.SampleRate = (int)mix.nSamplesPerSec;
                        session.BitsPerSample = mix.wBitsPerSample;
                        session.IsFloat = isFloat;
                        session.Direct48kMonoFloat = (isFloat && mix.nChannels == 1 && mix.nSamplesPerSec == TargetSampleRate && mix.wBitsPerSample == 32);
                    }
                    finally
                    {
                        Marshal.FreeCoTaskMem(mixPtr);
                    }
                }

                object captureObj;
                Guid iidCapture = IidAudioCaptureClient;
                hr = client.GetService(ref iidCapture, out captureObj);
                if (hr != 0 || captureObj == null)
                {
                    session.Dispose();
                    return null;
                }
                IAudioCaptureClient capture = captureObj as IAudioCaptureClient;
                if (capture == null)
                {
                    Marshal.ReleaseComObject(captureObj);
                    session.Dispose();
                    hr = unchecked((int)0x80004002);
                    return null;
                }
                session.Capture = capture;

                hr = client.Start();
                if (hr != 0)
                {
                    session.Dispose();
                    return null;
                }
                succeeded = true;
                return session;
            }
            finally
            {
                if (!succeeded)
                {
                    session.Dispose();
                }
            }
        }

        /// <summary>
        /// 将采集到的音频帧统一混缩为单声道 float32，并在需要时通过线性插值重采样至 48 kHz 后写入 stdout。
        /// </summary>
        private static unsafe void WriteFrames(
            Stream stdout,
            LoopbackSession session,
            IntPtr dataPtr,
            int frames,
            bool isSilent,
            ref byte[] outBuffer,
            ref float[] monoScratch,
            ref double resamplePos)
        {
            if (session.Direct48kMonoFloat)
            {
                int byteCount = frames * 4;
                if (outBuffer.Length < byteCount) outBuffer = new byte[byteCount];
                if (isSilent)
                {
                    Array.Clear(outBuffer, 0, byteCount);
                }
                else
                {
                    Marshal.Copy(dataPtr, outBuffer, 0, byteCount);
                }
                stdout.Write(outBuffer, 0, byteCount);
                return;
            }

            if (monoScratch.Length < frames) monoScratch = new float[frames];
            if (isSilent)
            {
                Array.Clear(monoScratch, 0, frames);
            }
            else
            {
                int ch = session.Channels;
                if (session.IsFloat && session.BitsPerSample == 32)
                {
                    float* src = (float*)dataPtr.ToPointer();
                    for (int i = 0; i < frames; i++)
                    {
                        float sum = 0f;
                        int baseIdx = i * ch;
                        for (int c = 0; c < ch; c++) sum += src[baseIdx + c];
                        float v = sum / ch;
                        if (float.IsNaN(v) || float.IsInfinity(v)) v = 0f;
                        monoScratch[i] = v;
                    }
                }
                else if (!session.IsFloat && session.BitsPerSample == 16)
                {
                    short* src = (short*)dataPtr.ToPointer();
                    for (int i = 0; i < frames; i++)
                    {
                        float sum = 0f;
                        int baseIdx = i * ch;
                        for (int c = 0; c < ch; c++) sum += src[baseIdx + c] / 32768f;
                        monoScratch[i] = sum / ch;
                    }
                }
                else if (!session.IsFloat && session.BitsPerSample == 24)
                {
                    byte* src = (byte*)dataPtr.ToPointer();
                    for (int i = 0; i < frames; i++)
                    {
                        float sum = 0f;
                        int baseIdx = i * ch;
                        for (int c = 0; c < ch; c++)
                        {
                            int byteIdx = (baseIdx + c) * 3;
                            int sample = src[byteIdx] | (src[byteIdx + 1] << 8) | ((sbyte)src[byteIdx + 2] << 16);
                            sum += sample / 8388608f;
                        }
                        monoScratch[i] = sum / ch;
                    }
                }
                else if (!session.IsFloat && session.BitsPerSample == 32)
                {
                    int* src = (int*)dataPtr.ToPointer();
                    for (int i = 0; i < frames; i++)
                    {
                        double sum = 0.0;
                        int baseIdx = i * ch;
                        for (int c = 0; c < ch; c++) sum += src[baseIdx + c] / 2147483648.0;
                        monoScratch[i] = (float)(sum / ch);
                    }
                }
                else
                {
                    throw new InvalidOperationException("Unsupported PCM format");
                }
            }

            if (session.SampleRate == TargetSampleRate)
            {
                int byteCount = frames * 4;
                if (outBuffer.Length < byteCount) outBuffer = new byte[byteCount];
                Buffer.BlockCopy(monoScratch, 0, outBuffer, 0, byteCount);
                stdout.Write(outBuffer, 0, byteCount);
                return;
            }

            // 按分数采样位置执行线性插值重采样，并将超出当前块的偏移结转到下一包以保持相位连续。
            double step = (double)session.SampleRate / TargetSampleRate;
            int maxOutFrames = (int)Math.Ceiling(frames / step) + 4;
            if (outBuffer.Length < maxOutFrames * 4) outBuffer = new byte[maxOutFrames * 4];

            int outCount = 0;
            fixed (byte* dstBytes = outBuffer)
            {
                float* dst = (float*)dstBytes;
                while (resamplePos < frames)
                {
                    int idx = (int)resamplePos;
                    double frac = resamplePos - idx;
                    float s0 = monoScratch[idx];
                    float s1 = (idx + 1 < frames) ? monoScratch[idx + 1] : s0;
                    dst[outCount++] = (float)(s0 + (s1 - s0) * frac);
                    resamplePos += step;
                }
            }
            resamplePos -= frames;
            if (resamplePos < 0.0) resamplePos = 0.0;

            if (outCount > 0)
            {
                stdout.Write(outBuffer, 0, outCount * 4);
            }
        }

        /// <summary>
        /// 从命令行参数中解析 `--ppid` 指定的父进程 PID，供存活检测使用。
        /// </summary>
        private static int ParseParentPid(string[] args)
        {
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (args[i] == "--ppid")
                {
                    int pid;
                    if (int.TryParse(args[i + 1], out pid) && pid > 0) return pid;
                }
            }
            return 0;
        }

        /// <summary>
        /// 安全地将结构化错误标记写入 stderr 并立即刷新缓冲区。
        /// </summary>
        private static void WriteError(string msg)
        {
            try
            {
                Console.Error.Write(msg + "\n");
                Console.Error.Flush();
            }
            catch { }
        }
    }
}
