import { probeBinary, runtimeDoctor } from "automation-core/doctor";

export async function mediaDoctor() {
  return {
    ...(await runtimeDoctor()),
    tools: {
      ffmpeg: await probeBinary("ffmpeg", ["-version"]),
      ffprobe: await probeBinary("ffprobe", ["-version"]),
    },
  };
}
