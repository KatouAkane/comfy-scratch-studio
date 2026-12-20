const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

export function formatBytesHuman(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  if (bytes >= 0.95 * GB) {
    return `${(bytes / GB).toFixed(2)} GB`;
  }
  return `${Math.max(1, Math.round(bytes / MB))} MB`;
}
