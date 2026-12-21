export const textByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

const pad = (value: number): string => String(value).padStart(2, "0");

export const pastedFileName = (date: Date): string =>
  `pasted-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.txt`;
