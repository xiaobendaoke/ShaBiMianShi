// macOS 系统音频（ScreenCaptureKit）采集辅助进程。
// 输出约束：stdout 仅输出 48000 Hz / 32-bit float / 单声道裸 PCM；stderr 输出 READY 或 ERROR:... 行。
// 退出码约定：0=父进程退出，1=权限不足或采集失败，2=音频格式不符约束，3=音频流异常停止，4=系统低于 macOS 13。
import Foundation
import ScreenCaptureKit
import CoreMedia
import AudioToolbox
import CoreGraphics

/// ScreenCaptureKit 音频流输出与错误回调代理，负责校验 PCM 格式、转发字节流并在静默期补写保活静音帧。
@available(macOS 13.0, *)
final class AudioOutput: NSObject, SCStreamOutput, SCStreamDelegate {
    private let queue: DispatchQueue
    private let silenceData = Array(repeating: Float32(0), count: 1920).withUnsafeBytes { Data($0) }
    private var lastWriteTime: UInt64 = DispatchTime.now().uptimeNanoseconds
    private var silenceTimer: DispatchSourceTimer?

    init(queue: DispatchQueue) {
        self.queue = queue
        super.init()
    }

    /// 在音频串行队列上启动 40ms 周期静音保活定时器，避免闭麦静默期尾音无法收束或触发主进程看门狗。
    func startSilenceKeepAlive() {
        queue.async { [weak self] in
            guard let self = self, self.silenceTimer == nil else { return }
            self.lastWriteTime = DispatchTime.now().uptimeNanoseconds
            let timer = DispatchSource.makeTimerSource(queue: self.queue)
            timer.schedule(deadline: .now() + .milliseconds(40), repeating: .milliseconds(40))
            timer.setEventHandler { [weak self] in
                guard let self = self else { return }
                let now = DispatchTime.now().uptimeNanoseconds
                if now &- self.lastWriteTime >= 40_000_000 {
                    FileHandle.standardOutput.write(self.silenceData)
                    self.lastWriteTime = now
                }
            }
            self.silenceTimer = timer
            timer.resume()
        }
    }

    /// 接收音频采样缓冲，强制校验 48000 Hz / 32-bit float / 单声道约束后写出到 stdout。
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sampleBuffer.isValid,
              let format = sampleBuffer.formatDescription,
              let description = CMAudioFormatDescriptionGetStreamBasicDescription(format),
              let block = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
        let audio = description.pointee
        guard audio.mChannelsPerFrame == 1, audio.mBitsPerChannel == 32,
              audio.mFormatFlags & kAudioFormatFlagIsFloat != 0, audio.mSampleRate == 48000 else {
            // 音频格式与下游约定不一致时以退出码 2 快速失败，避免输出错乱的采样流。
            FileHandle.standardError.write(Data("ERROR:pcm channels=\(audio.mChannelsPerFrame) bits=\(audio.mBitsPerChannel) rate=\(audio.mSampleRate)\n".utf8)); exit(2)
        }
        let count = CMBlockBufferGetDataLength(block)
        guard count > 0 else { return }
        var data = Data(count: count)
        let status: OSStatus = data.withUnsafeMutableBytes { buffer in
            guard let base = buffer.baseAddress else { return kCMBlockBufferBadPointerParameterErr }
            return CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: count, destination: base)
        }
        if status == kCMBlockBufferNoErr {
            FileHandle.standardOutput.write(data)
            lastWriteTime = DispatchTime.now().uptimeNanoseconds
        }
    }
    /// 音频流因系统权限变更或设备异常中断时，上报错误码并以退出码 3 终止进程。
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        FileHandle.standardError.write(Data("ERROR:stopped code=\((error as NSError).code)\n".utf8)); exit(3)
    }
}

/// 进程入口：请求录屏权限、配置最小画面开销的纯音频采集流并维持生命周期。
@main struct SystemAudio {
    /// 启动 ScreenCaptureKit 捕获并在检测到父进程退出（被 launchd 托管）后主动结束。
    static func main() async {
        guard #available(macOS 13.0, *) else {
            FileHandle.standardError.write(Data("ERROR:macOS 13 required\n".utf8)); exit(4)
        }
        do {
            if !CGPreflightScreenCaptureAccess() && !CGRequestScreenCaptureAccess() {
                FileHandle.standardError.write(Data("ERROR:permission code=-3801\n".utf8)); exit(1)
            }
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first else { throw NSError(domain: "NoDisplay", code: 1) }
            let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
            let configuration = SCStreamConfiguration()
            // 将视频尺寸与帧率压到最低，以最小系统开销仅采集排除本进程后的系统音频。
            configuration.width = 2; configuration.height = 2
            configuration.minimumFrameInterval = CMTime(value: 1, timescale: 1)
            configuration.capturesAudio = true
            configuration.excludesCurrentProcessAudio = true
            configuration.sampleRate = 48000; configuration.channelCount = 1
            let queue = DispatchQueue(label: "interview.audio")
            let output = AudioOutput(queue: queue)
            let stream = SCStream(filter: filter, configuration: configuration, delegate: output)
            try stream.addStreamOutput(output, type: .audio, sampleHandlerQueue: queue)
            try await stream.startCapture()
            FileHandle.standardError.write(Data("READY\n".utf8))
            output.startSilenceKeepAlive()
            // 保持流与代理实例存活；子进程生命周期由父进程托管。
            while true { try await Task.sleep(nanoseconds: 1_000_000_000); if getppid() == 1 { exit(0) }; _ = stream; _ = output }
        } catch {
            let code = (error as NSError).code
            FileHandle.standardError.write(Data("ERROR:\(code == -3801 ? "permission" : "capture") code=\(code)\n".utf8)); exit(1)
        }
    }
}
