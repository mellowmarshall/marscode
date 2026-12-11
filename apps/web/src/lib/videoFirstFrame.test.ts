import { describe, expect, it } from "vite-plus/test";

import { prepareVideoFirstFrame } from "./videoFirstFrame";

type PreviewVideo = Parameters<typeof prepareVideoFirstFrame>[0];

function previewVideo(overrides: Partial<PreviewVideo> = {}): PreviewVideo & {
  readonly seeks: number[];
} {
  let currentTime = overrides.currentTime ?? 0;
  const seeks: number[] = [];
  return {
    autoplay: false,
    paused: true,
    seeking: false,
    readyState: 1,
    duration: 5,
    played: { length: 0, start: () => 0, end: () => 0 },
    src: "https://environment.test/api/assets/signed/video.mp4?signature=example",
    ...overrides,
    get currentTime() {
      return currentTime;
    },
    set currentTime(value: number) {
      currentTime = value;
      seeks.push(value);
    },
    seeks,
  };
}

describe("prepareVideoFirstFrame", () => {
  it.each([
    ["video.mp4#t=0,4", []],
    ["video.mp4#xywh=0,0,100,100&%74=3", []],
    ["video%23t=3.mp4", [0]],
  ])("distinguishes temporal fragments from encoded filename hashes: %s", (path, expectedSeeks) => {
    const video = previewVideo({ src: `https://environment.test/${path}` });

    prepareVideoFirstFrame(video);

    expect(video.seeks).toEqual(expectedSeeks);
  });

  it("skips seeking when frame 0 is already decoded", () => {
    const video = previewVideo({ readyState: 2 });

    prepareVideoFirstFrame(video);

    expect(video.seeks).toEqual([]);
  });
});
