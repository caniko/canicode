// Bytes 6–7 of the serve-emu v1 header were reserved (zero on H.264-only hubs).
export const AndroidVideoCodecId = { h264: 0, h265: 1, av1: 2 } as const;
export type AndroidVideoCodec = keyof typeof AndroidVideoCodecId;
export const ANDROID_VIDEO_OFFER = "video-codecs";
