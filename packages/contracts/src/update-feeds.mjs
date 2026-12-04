export const CHANNEL_STABLE = "stable";
export const CHANNEL_BETA = "beta";
export const CHANNEL_10 = "1.0";

export const OBS_BUCKET = "aichatoffice-test";
export const OBS_REGION = "cn-north-4";
export const OBS_PREFIX = "officedex";
export const OBS_ORIGIN = `https://${OBS_BUCKET}.obs.${OBS_REGION}.myhuaweicloud.com`;

export const MANIFEST_URLS = Object.freeze({
  [CHANNEL_BETA]: "https://raw.githubusercontent.com/officecli/officedex-dist/main/channels/beta/manifest.json",
  [CHANNEL_STABLE]: "https://raw.githubusercontent.com/officecli/officedex-dist/main/manifest.json",
  [CHANNEL_10]: `${OBS_ORIGIN}/${OBS_PREFIX}/channels/1.0/manifest.json`,
});
