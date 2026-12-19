const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const run = promisify(execFile);

// Probe the exact bytes that passed the workspace export checks. MP4 can be voice-only.
async function prepareMp4(fileBuffer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-video-"));
  const input = path.join(dir, "clip.mp4");
  const options = { timeout: 8000, maxBuffer: 2 * 1024 * 1024, encoding: "buffer" };
  const flags = ["-v", "error", "-protocol_whitelist", "file", "-f", "mov"];
  try {
    await fs.writeFile(input, fileBuffer, { mode: 0o600, flag: "wx" });
    const info = await run("ffprobe", [...flags, "-show_entries", "stream=codec_type:stream_disposition=attached_pic:format=duration", "-of", "json", input], options);
    const { streams, format } = JSON.parse(info.stdout.toString());
    const duration = Math.max(1, Math.round(Number(format?.duration) * 1000)) || null;
    const track = streams.findIndex(s => s.codec_type === "video" && !s.disposition?.attached_pic);
    if (track === -1 && streams.some(s => s.codec_type === "audio")) return { msgType: "audio", fileType: "opus", duration };
    if (track < 0) return { msgType: "file", fileType: "stream" };
    const { stdout } = await run("ffmpeg", ["-nostdin", ...flags, "-threads", "1", "-i", input, "-map", "0:" + track,
      "-frames:v", "1", "-vf", "scale=480:-2", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"], options);
    if (!stdout.length) throw Error("No video frame");
    return { msgType: "media", duration, cover: stdout };
  } catch {
    // No ffmpeg or an unsupported codec: keep the original downloadable file.
    return { msgType: "file", fileType: "stream" };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
module.exports = { prepareMp4 };
