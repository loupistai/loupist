export const isMacPlatform = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const isWindowsPlatform = () => typeof navigator !== "undefined" && /^Win/.test(navigator.platform);
